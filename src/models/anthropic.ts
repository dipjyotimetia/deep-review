import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { ProviderError, type ModelProvider, type ModelReply, type ModelRequest } from "./provider.ts";

const REQUEST_TIMEOUT_MS = 120_000;

export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic";
  private readonly client: Anthropic;

  constructor(apiKey: string, baseURL?: string) {
    this.client = new Anthropic({
      apiKey,
      ...(baseURL ? { baseURL } : {}),
      timeout: REQUEST_TIMEOUT_MS,
      // The SDK would retry on its own, but a retry it does not tell us about is money we cannot account for.
      maxRetries: 0,
    });
  }

  async generate<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply> {
    try {
      const message = await this.client.messages.create(
        { ...this.body(request), max_tokens: request.maxOutputTokens },
        { signal },
      );
      const text = message.content.findLast((b) => b.type === "text")?.text ?? "";
      const stop =
        message.stop_reason === "end_turn"
          ? "complete"
          : message.stop_reason === "refusal"
            ? "refused"
            : message.stop_reason === "schema_enforcement_failed"
              ? "schema-failed"
              : "truncated";
      return {
        text,
        stop,
        usage: {
          input: message.usage.input_tokens,
          output: message.usage.output_tokens,
          cacheRead: message.usage.cache_read_input_tokens ?? 0,
          cacheWrite: message.usage.cache_creation_input_tokens ?? 0,
        },
      };
    } catch (error) {
      throw toProviderError(error);
    }
  }

  async countTokens<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<number> {
    try {
      return (await this.client.messages.countTokens(this.body(request), { signal, timeout: 15_000 })).input_tokens;
    } catch (error) {
      throw toProviderError(error);
    }
  }

  private body<T>(request: ModelRequest<T>) {
    return {
      model: request.model,
      system: [
        {
          type: "text" as const,
          text: request.system,
          ...(request.cacheSystem ? { cache_control: { type: "ephemeral" as const } } : {}),
        },
      ],
      messages: [{ role: "user" as const, content: content(request) }],
      thinking: { type: "adaptive" as const },
      output_config: { effort: request.effort, format: zodOutputFormat(request.schema) },
    };
  }
}

function content({ user, sharedPrefix = 0 }: ModelRequest<unknown>) {
  if (sharedPrefix <= 0 || sharedPrefix >= user.length) return user;
  return [
    { type: "text" as const, text: user.slice(0, sharedPrefix), cache_control: { type: "ephemeral" as const } },
    { type: "text" as const, text: user.slice(sharedPrefix) },
  ];
}

function toProviderError(error: unknown): ProviderError {
  if (error instanceof Anthropic.APIUserAbortError) return new ProviderError("Request cancelled", "ambiguous", false);
  if (error instanceof Anthropic.APIConnectionTimeoutError)
    return new ProviderError("Request timed out", "ambiguous", true);
  if (error instanceof Anthropic.APIConnectionError) return new ProviderError("Connection lost", "ambiguous", true);
  if (error instanceof Anthropic.RateLimitError) {
    const seconds = Number(error.headers?.get("retry-after"));
    return new ProviderError("Rate limited", "unbilled", true, seconds > 0 ? seconds * 1000 : null);
  }
  if (error instanceof Anthropic.AuthenticationError)
    return new ProviderError("The API key was rejected", "unbilled", false);
  if (error instanceof Anthropic.APIError && typeof error.status === "number") {
    // Error bodies can quote the request, so only the status and type are kept.
    const message = `Provider error ${error.status}${error.type ? ` (${error.type})` : ""}`;
    if (error.status === 529) return new ProviderError(message, "unbilled", true);
    return error.status >= 500
      ? new ProviderError(message, "ambiguous", true)
      : new ProviderError(message, "unbilled", false);
  }
  return new ProviderError(`Unexpected provider failure (${(error as Error)?.name ?? "unknown"})`, "ambiguous", false);
}
