import OpenAI from "openai";
import { zodResponseFormat, zodTextFormat } from "openai/helpers/zod";
import { ProviderError, statusError, type ModelProvider, type ModelReply, type ModelRequest } from "./provider.ts";

const REQUEST_TIMEOUT_MS = 120_000;
const SCHEMA_NAME = "reply";

const client = (apiKey: string, baseURL?: string) =>
  // Retries belong to the gateway, which has to pay for them. The other options would be read from the environment.
  new OpenAI({
    apiKey,
    baseURL: baseURL ?? "https://api.openai.com/v1",
    organization: null,
    project: null,
    timeout: REQUEST_TIMEOUT_MS,
    maxRetries: 0,
  });

export class OpenAIProvider implements ModelProvider {
  readonly name = "openai";
  private readonly client: OpenAI;

  constructor(apiKey: string, baseURL?: string) {
    this.client = client(apiKey, baseURL);
  }

  async generate<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply> {
    try {
      const r = await this.client.responses.create(
        { ...this.body(request), max_output_tokens: request.maxOutputTokens, store: false },
        { signal },
      );
      const refused = r.output.some(
        (item) => item.type === "message" && item.content.some((c) => c.type === "refusal"),
      );
      const cached = r.usage?.input_tokens_details.cached_tokens ?? 0;
      const written = r.usage?.input_tokens_details.cache_write_tokens ?? 0;
      return {
        text: r.output_text,
        stop:
          refused || r.incomplete_details?.reason === "content_filter"
            ? "refused"
            : r.status === "completed"
              ? "complete"
              : "truncated",
        usage: {
          input: Math.max(0, (r.usage?.input_tokens ?? 0) - cached - written),
          // Includes reasoning.
          output: r.usage?.output_tokens ?? 0,
          cacheRead: cached,
          cacheWrite: written,
        },
      };
    } catch (error) {
      throw toProviderError(error);
    }
  }

  async countTokens<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<number> {
    try {
      return (await this.client.responses.inputTokens.count(this.body(request), { signal, timeout: 15_000 }))
        .input_tokens;
    } catch (error) {
      throw toProviderError(error);
    }
  }

  private body<T>(request: ModelRequest<T>) {
    return {
      model: request.model,
      instructions: request.system,
      input: request.user,
      reasoning: { effort: request.effort },
      text: { format: zodTextFormat(request.schema, SCHEMA_NAME) },
    };
  }
}

/** Any server that speaks the Chat Completions API: OpenRouter, Azure, vLLM, Ollama and others. */
export class OpenAICompatibleProvider implements ModelProvider {
  readonly name = "openai-compatible";
  private readonly client: OpenAI;

  constructor(apiKey: string, baseURL: string) {
    this.client = client(apiKey || "none", baseURL);
  }

  async generate<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply> {
    try {
      // Reasoning effort is left out, because servers disagree about it and many refuse it.
      const r = await this.client.chat.completions.create(
        {
          model: request.model,
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.user },
          ],
          max_tokens: request.maxOutputTokens,
          response_format: zodResponseFormat(request.schema, SCHEMA_NAME),
        },
        { signal },
      );
      const choice = r.choices[0];
      if (!r.usage)
        throw new ProviderError("The server did not report token usage, so its cost is unknown", "ambiguous", false);
      const cached = r.usage.prompt_tokens_details?.cached_tokens ?? 0;
      return {
        text: withoutFence(choice?.message.content ?? ""),
        stop:
          choice?.message.refusal || choice?.finish_reason === "content_filter"
            ? "refused"
            : choice?.finish_reason === "stop"
              ? "complete"
              : "truncated",
        usage: {
          input: r.usage.prompt_tokens - cached,
          output: r.usage.completion_tokens,
          cacheRead: cached,
          cacheWrite: 0,
        },
      };
    } catch (error) {
      throw toProviderError(error);
    }
  }

  /** There is no common way to count, so the gateway falls back to its own high estimate. */
  countTokens(): Promise<number> {
    return Promise.reject(new ProviderError("Counting is not supported", "unbilled", false));
  }
}

/** Models without enforced schemas like to wrap JSON in a code block. */
export const withoutFence = (text: string): string =>
  /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/.exec(text)?.[1] ?? text;

function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof OpenAI.APIUserAbortError) return new ProviderError("Request cancelled", "ambiguous", false);
  if (error instanceof OpenAI.APIConnectionTimeoutError)
    return new ProviderError("Request timed out", "ambiguous", true);
  if (error instanceof OpenAI.APIConnectionError) return new ProviderError("Connection lost", "ambiguous", true);
  if (error instanceof OpenAI.APIError && typeof error.status === "number") {
    // An empty account is reported as a rate limit, but waiting does not help.
    if (error.code === "insufficient_quota")
      return new ProviderError("The account has no credit left", "unbilled", false);
    return statusError(error.status, Number((error.headers as Headers | undefined)?.get("retry-after")));
  }
  return new ProviderError(`Unexpected provider failure (${(error as Error)?.name ?? "unknown"})`, "ambiguous", false);
}
