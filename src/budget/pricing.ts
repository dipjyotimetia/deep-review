import type { Config } from "../config/schema.ts";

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

/** Source: https://platform.claude.com/docs/en/about-claude/pricing, checked 2026-12-25. */
const BUILT_IN: Record<string, PriceEntry> = {
  "claude-haiku-5-5": {
    standard: usdPerMillion(0.1, 0.5, 0.125, 0.01),
    long: { above: 100_000, rates: usdPerMillion(0.5, 2.5, 0.625, 0.05) },
  },
  "claude-sonnet-5-6": { standard: usdPerMillion(2, 10, 2.5, 0.1) },
  "claude-opus-5-6": { standard: usdPerMillion(4, 20, 5, 0.2) },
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

  private rates(model: string, promptTokens: number): Rates {
    const entry = this.entries[model];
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
