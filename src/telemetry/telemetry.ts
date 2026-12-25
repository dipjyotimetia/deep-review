import type { TokenUsage } from "../budget/pricing.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";
const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

export interface Span {
  name: string;
  startMs: number;
  durationMs: number;
  ok: boolean;
}

/**
 * Structured logs, counters and stage timings. Nothing leaves the process: the numbers go into the
 * report and the job summary. Callers pass counts, IDs and paths, never source code or prompts.
 */
export class Telemetry {
  readonly startedAt = Date.now();
  readonly spans: Span[] = [];
  readonly counters: Record<string, number> = {};
  readonly models: Record<string, TokenUsage & { calls: number; costMicros: number }> = {};

  /** The part of the budget that a subscription covers instead of a bill. */
  subscriptionMicros = 0;

  private configured: LogLevel = "info";

  constructor(
    /** Set by the caller. Wins over the configuration file. */
    private readonly forced: LogLevel | null = null,
    private readonly write: (line: string, level: LogLevel) => void = (line) => console.error(line),
  ) {}

  configure(level: LogLevel): void {
    this.configured = level;
  }

  log(level: LogLevel, message: string, fields: Record<string, string | number | boolean | null> = {}): void {
    if (LEVELS.indexOf(level) < LEVELS.indexOf(this.forced ?? this.configured)) return;
    this.write(JSON.stringify({ time: new Date().toISOString(), level, message, ...fields }), level);
  }

  count(name: string, by = 1): void {
    this.counters[name] = (this.counters[name] ?? 0) + by;
  }

  modelCall(task: string, model: string, usage: TokenUsage, costMicros: number): void {
    const total = (this.models[model] ??= {
      calls: 0,
      costMicros: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    total.calls++;
    total.costMicros += costMicros;
    total.input += usage.input;
    total.output += usage.output;
    total.cacheRead += usage.cacheRead;
    total.cacheWrite += usage.cacheWrite;
    this.count("review_llm_input_tokens_total", usage.input + usage.cacheRead + usage.cacheWrite);
    this.count("review_llm_output_tokens_total", usage.output);
    this.count("review_llm_cache_read_tokens_total", usage.cacheRead);
    this.log("debug", "model call", { task, model, inputTokens: usage.input, outputTokens: usage.output, costMicros });
  }

  async span<T>(name: string, run: () => Promise<T>): Promise<T> {
    const start = Date.now();
    let ok = false;
    try {
      const value = await run();
      ok = true;
      return value;
    } finally {
      const span = { name, startMs: start - this.startedAt, durationMs: Date.now() - start, ok };
      this.spans.push(span);
      this.log("debug", "stage finished", { stage: name, durationMs: span.durationMs, ok });
    }
  }
}
