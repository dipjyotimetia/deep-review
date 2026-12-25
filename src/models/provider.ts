import type * as z from "zod/v4";
import type { TokenUsage } from "../budget/pricing.ts";
import type { Config } from "../config/schema.ts";
import type { ProviderId } from "./catalog.ts";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRequest<T> {
  /** What the call is for. Used in metrics and by the scripted provider. */
  task:
    | "generate"
    | "direct-review"
    | "overview"
    | "counterexample"
    | "judge"
    | "second-judge"
    | "rerank"
    | "revalidate"
    | "reproduce"
    | "explain"
    | "match";
  provider: ProviderId;
  model: string;
  effort: Effort;
  maxOutputTokens: number;
  /** Stable text first. It is the cached prefix. */
  system: string;
  cacheSystem: boolean;
  /** How many characters at the start of `user` another request of this review repeats. They are cached. */
  sharedPrefix?: number;
  user: string;
  schema: z.ZodType<T>;
}

/** The part of a request that comes from the configuration. */
export const roleSettings = (role: Config["models"]["judge"]) => ({
  provider: role.provider,
  model: role.model,
  effort: role.effort,
  maxOutputTokens: role["max-output-tokens"],
});

export interface ModelReply {
  text: string;
  stop: "complete" | "truncated" | "refused" | "schema-failed";
  usage: TokenUsage;
}

/**
 * How a failed call affects the budget:
 * "unbilled"  the provider rejected it, so the reservation is returned
 * "ambiguous" it may have run, so the reservation is kept as spent
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly billing: "unbilled" | "ambiguous",
    readonly retryable: boolean,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

/** For providers that only tell us an HTTP status. Bodies can quote the request, so they are never kept. */
export function statusError(status: number, retryAfterSeconds = 0): ProviderError {
  if (status === 401 || status === 403) return new ProviderError("The API key was rejected", "unbilled", false);
  if (status === 429)
    return new ProviderError("Rate limited", "unbilled", true, retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : null);
  if (status >= 500) return new ProviderError(`Provider error ${status}`, "ambiguous", true);
  return new ProviderError(`Provider error ${status}`, "unbilled", false);
}

export interface ModelProvider {
  readonly name: string;
  /** One attempt. Retries belong to the gateway, because each attempt needs its own reservation. */
  generate<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply>;
  countTokens<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<number>;
}
