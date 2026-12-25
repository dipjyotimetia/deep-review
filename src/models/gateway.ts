import type { BudgetController, Phase } from "../budget/controller.ts";
import type { PriceTable } from "../budget/pricing.ts";
import { estimateTokens } from "../evidence/store.ts";
import type { Telemetry } from "../telemetry/telemetry.ts";
import { isSubscription } from "./catalog.ts";
import { ProviderError, type ModelProvider, type ModelRequest } from "./provider.ts";

const MAX_ATTEMPTS = 3;
/** A request that was turned away costs nothing. Giving up on it early leaves code unread, so there is more patience. */
const MAX_UNBILLED_ATTEMPTS = 6;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 20_000;
/** The provider calls its own token count an estimate. */
const COUNT_MARGIN = 1.05;
/** With less than this share of its output limit, a request is more likely to be cut off than to be useful. */
const MIN_OUTPUT_SHARE = 0.5;
/** The configuration's own upper bound for one reply. */
const MAX_OUTPUT_TOKENS = 32_000;

export class ModelUnavailable extends Error {}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** The only way to reach a model. No reservation, no request. */
export class ModelGateway {
  constructor(
    private readonly provider: ModelProvider,
    private readonly budget: BudgetController,
    private readonly prices: PriceTable,
    private readonly telemetry: Telemetry,
    private readonly signal: AbortSignal,
    private readonly backoffMs = BASE_BACKOFF_MS,
  ) {}

  /** Throws BudgetExhausted or ModelUnavailable. Never returns output that failed the schema. */
  async call<T>(request: ModelRequest<T>, phase: Phase): Promise<T> {
    const promptTokens = await this.promptTokens(request);
    const prices = this.prices.forProvider(request.provider);
    const subscription = isSubscription(request.provider);
    // Only Anthropic lets us decide what is cached. Elsewhere, any prompt may be written to a cache.
    const caching = request.cacheSystem || (request.sharedPrefix ?? 0) > 0 || request.provider !== "anthropic";
    const cost = (outputTokens: number) => prices.worstCaseMicros(request.model, promptTokens, outputTokens, caching);
    let wanted = request.maxOutputTokens;
    let least = Math.ceil(wanted * MIN_OUTPUT_SHARE);
    let schemaRecoveries = 0;

    for (let attempt = 1; ; attempt++) {
      // The last request of a review often finds less money than its full limit needs. A lower limit keeps the
      // reservation honest and still gets an answer. Usually that request is the second opinion on a critical finding.
      const reservation = await this.budget.reserve(cost(wanted), phase, this.signal, cost(least));
      const granted =
        reservation.micros === cost(wanted)
          ? wanted
          : Math.max(
              least,
              Math.min(wanted, prices.affordableOutput(request.model, promptTokens, reservation.micros, caching)),
            );
      let reply;
      try {
        reply = await this.provider.generate({ ...request, maxOutputTokens: granted }, this.signal);
      } catch (error) {
        const failure =
          error instanceof ProviderError ? error : new ProviderError("Provider crashed", "ambiguous", false);
        if (failure.billing === "unbilled") this.budget.cancel(reservation);
        else {
          this.budget.retain(reservation);
          if (subscription) this.telemetry.subscriptionMicros += reservation.micros;
        }
        this.telemetry.count("review_llm_errors_total");
        const most = failure.billing === "unbilled" ? MAX_UNBILLED_ATTEMPTS : MAX_ATTEMPTS;
        if (!failure.retryable || attempt >= most || this.signal.aborted) throw new ModelUnavailable(failure.message);
        const backoff = failure.retryAfterMs ?? this.backoffMs * 2 ** (attempt - 1) * (0.5 + Math.random());
        if (backoff > MAX_BACKOFF_MS)
          throw new ModelUnavailable(`${failure.message}; the provider asked for a longer wait than a review allows`);
        await sleep(backoff, this.signal);
        continue;
      }

      const spent = prices.costMicros(request.model, reply.usage);
      this.budget.settle(reservation, spent);
      if (subscription) this.telemetry.subscriptionMicros += spent;
      this.telemetry.modelCall(request.task, `${request.provider}/${request.model}`, reply.usage, spent);

      if (reply.stop === "refused") throw new ModelUnavailable("The model declined the request");
      if (reply.stop === "complete") {
        const parsed = parse(request, reply.text);
        if (parsed.ok) return parsed.value;
      }
      // One more try for a malformed or cut-off reply. A second failure means the prompt is the problem.
      if (schemaRecoveries++ >= 1)
        throw new ModelUnavailable(`The model did not return a usable reply (${reply.stop})`);
      this.telemetry.count("review_schema_recoveries_total");
      if (reply.stop === "truncated") {
        // The same limit would cut it off at the same place.
        least = Math.min(granted + 1, MAX_OUTPUT_TOKENS);
        wanted = Math.max(least, Math.min(granted * 2, MAX_OUTPUT_TOKENS));
      }
    }
  }

  private async promptTokens<T>(request: ModelRequest<T>): Promise<number> {
    const local = estimateTokens(request.system + request.user) + 1500;
    try {
      return Math.ceil((await this.provider.countTokens(request, this.signal)) * COUNT_MARGIN);
    } catch {
      // Counting is free but can fail. Source code can be denser than prose, so allow for twice the estimate.
      return local * 2;
    }
  }
}

function parse<T>(request: ModelRequest<T>, text: string): { ok: true; value: T } | { ok: false } {
  try {
    const result = request.schema.safeParse(JSON.parse(text));
    return result.success ? { ok: true, value: result.data } : { ok: false };
  } catch {
    return { ok: false };
  }
}
