import type * as z from "zod/v4";
import type { TokenUsage } from "../budget/pricing.ts";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRequest<T> {
  /** What the call is for. Used in metrics and by the scripted provider. */
  task: "generate" | "direct-review" | "counterexample" | "judge" | "second-judge" | "rerank";
  model: string;
  effort: Effort;
  maxOutputTokens: number;
  /** Stable text first. It is the cached prefix. */
  system: string;
  cacheSystem: boolean;
  user: string;
  schema: z.ZodType<T>;
}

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

export interface ModelProvider {
  readonly name: string;
  /** One attempt. Retries belong to the gateway, because each attempt needs its own reservation. */
  generate<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply>;
  countTokens<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<number>;
}
