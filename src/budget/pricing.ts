import type { Config } from "../config/schema.ts";
import { isSubscription, type ProviderId } from "../models/catalog.ts";

/** Integer nano-dollars per token. 1 USD per million tokens = 1000 nano-dollars per token. */
export interface Rates {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

interface PriceEntry {
  standard: Rates;
  /** Rates for the whole request once its prompt is longer than `above` tokens. */
  long?: { above: number; rates: Rates };
}

const usdPerMillion = (input: number, output: number, cacheWrite: number, cacheRead: number): Rates => ({
  input: Math.round(input * 1000),
  output: Math.round(output * 1000),
  cacheWrite: Math.round(cacheWrite * 1000),
  cacheRead: Math.round(cacheRead * 1000),
});

/**
 * Checked 2026-12-25:
 * https://platform.claude.com/docs/en/about-claude/pricing
 * https://developers.openai.com/api/docs/pricing
 * https://ai.google.dev/gemini-api/docs/pricing (the rates that apply from 1 January 2027)
 */
const BUILT_IN: Record<string, PriceEntry> = {
  "claude-haiku-5-5": {
    standard: usdPerMillion(0.1, 0.5, 0.125, 0.01),
    long: { above: 100_000, rates: usdPerMillion(0.5, 2.5, 0.625, 0.05) },
  },
  "claude-sonnet-5-6": { standard: usdPerMillion(2, 10, 2.5, 0.1) },
  "claude-opus-5-6": { standard: usdPerMillion(4, 20, 5, 0.2) },
  "claude-opus-5-5": { standard: usdPerMillion(4, 20, 5, 0.2) },
  "claude-sonnet-5-5": { standard: usdPerMillion(2, 10, 2.5, 0.1) },
  "gpt-6-luna": {
    standard: usdPerMillion(0.1, 0.5, 0.125, 0.01),
    long: { above: 272_000, rates: usdPerMillion(0.2, 0.75, 0.25, 0.02) },
  },
  "gpt-6.1-terra": {
    standard: usdPerMillion(1, 5, 1.25, 0.05),
    long: { above: 272_000, rates: usdPerMillion(2, 7.5, 2.5, 0.1) },
  },
  "gpt-6.2-sol": {
    standard: usdPerMillion(2, 10, 2.5, 0.1),
    long: { above: 272_000, rates: usdPerMillion(4, 15, 5, 0.2) },
  },
  "gpt-6.3-astra": {
    standard: usdPerMillion(8, 40, 10, 0.4),
    long: { above: 272_000, rates: usdPerMillion(16, 60, 20, 0.8) },
  },
  "gemini-3.5-flash-lite": { standard: usdPerMillion(0.3, 2.5, 0.3, 0.03) },
  "gemini-3.8-flash": { standard: usdPerMillion(1.5, 7.5, 1.5, 0.15) },
  "gemini-4-argon": { standard: usdPerMillion(4, 20, 4, 0.2) },
};

export interface TokenUsage {
  /** Uncached input tokens. */
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

export class PriceTable {
  private readonly entries: Record<string, PriceEntry>;
  private unpriced: PriceEntry | null = null;

  constructor(custom: Config["models"]["pricing"] = {}) {
    this.entries = { ...BUILT_IN };
    for (const [model, p] of Object.entries(custom)) {
      this.entries[model] = {
        standard: usdPerMillion(p.input, p.output, p["cache-write"] ?? p.input * 2, p["cache-read"] ?? p.input),
      };
    }
  }

  has(model: string): boolean {
    return model in this.entries;
  }

  /**
   * A plan has no price per token. Its calls count at the API's list price, so that the same limits apply,
   * and at nothing when there is no list price. The call limit still holds then.
   */
  forProvider(provider: ProviderId): PriceTable {
    if (!isSubscription(provider)) return this;
    const table = new PriceTable();
    for (const [model, entry] of Object.entries(this.entries)) table.entries[model] = entry;
    table.unpriced = { standard: usdPerMillion(0, 0, 0, 0) };
    return table;
  }

  private rates(model: string, promptTokens: number): Rates {
    // Copilot writes "claude-sonnet-5.5" for "claude-sonnet-5-5".
    const entry = this.entries[model] ?? (this.unpriced && (this.entries[model.replaceAll(".", "-")] ?? this.unpriced));
    // An unpriced model cannot be budgeted, so it is refused rather than treated as free.
    if (!entry) throw new Error(`No price is known for model "${model}". Add it under models.pricing.`);
    return entry.long && promptTokens > entry.long.above ? entry.long.rates : entry.standard;
  }

  costMicros(model: string, usage: TokenUsage): number {
    const r = this.rates(model, usage.input + usage.cacheRead + usage.cacheWrite);
    const nanos =
      usage.input * r.input + usage.output * r.output + usage.cacheWrite * r.cacheWrite + usage.cacheRead * r.cacheRead;
    return Math.ceil(nanos / 1000);
  }

  /** The most output that a reservation of this size pays for. The inverse of worstCaseMicros. */
  affordableOutput(model: string, promptTokens: number, micros: number, caching: boolean): number {
    const { output } = this.rates(model, promptTokens);
    if (output === 0) return Number.MAX_SAFE_INTEGER;
    // Costs are rounded up to whole micro-dollars, so one is kept back.
    return Math.max(
      0,
      Math.floor(((micros - this.worstCaseMicros(model, promptTokens, 0, caching) - 1) * 1000) / output),
    );
  }

  /** Upper bound: nothing is read from cache, and everything is written to it when caching is on. */
  worstCaseMicros(model: string, promptTokens: number, maxOutputTokens: number, caching: boolean): number {
    return this.costMicros(model, {
      input: caching ? 0 : promptTokens,
      cacheWrite: caching ? promptTokens : 0,
      cacheRead: 0,
      output: maxOutputTokens,
    });
  }
}
