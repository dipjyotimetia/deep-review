import { describe, expect, test } from "bun:test";
import * as z from "zod/v4";
import { BudgetController } from "../src/budget/controller.ts";
import { PriceTable } from "../src/budget/pricing.ts";
import { ModelGateway, ModelUnavailable } from "../src/models/gateway.ts";
import { ProviderError, type ModelProvider, type ModelReply, type ModelRequest } from "../src/models/provider.ts";
import { Telemetry } from "../src/telemetry/telemetry.ts";

const usage = { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 };
const reply = (text: string, stop: ModelReply["stop"] = "complete"): ModelReply => ({ text, stop, usage });
const request: ModelRequest<{ ok: boolean }> = {
  task: "judge",
  provider: "anthropic",
  model: "claude-sonnet-5-6",
  effort: "low",
  maxOutputTokens: 1000,
  system: "s",
  cacheSystem: false,
  user: "u",
  schema: z.object({ ok: z.boolean() }),
};

function setup(steps: (ModelReply | Error)[], maxCostMicros = 1_000_000) {
  const limits: number[] = [];
  const budget = new BudgetController({
    maxCostMicros,
    discoveryCostMicros: maxCostMicros,
    maxModelCalls: 20,
    maxEscalations: 0,
    maxConcurrentCalls: 2,
  });
  let calls = 0;
  const provider: ModelProvider = {
    name: "test",
    countTokens: async () => 1000,
    generate: async (r) => {
      limits.push(r.maxOutputTokens);
      const step = steps[calls++];
      if (step instanceof Error) throw step;
      return step!;
    },
  };
  const gateway = new ModelGateway(
    provider,
    budget,
    new PriceTable(),
    new Telemetry("error"),
    new AbortController().signal,
    1,
  );
  return { budget, limits, calls: () => calls, run: () => gateway.call(request, "judgement") };
}

// 1050 input tokens at $2 and 1000 output tokens at $10 per million.
const RESERVED = 12_100;
const ACTUAL = 3_000;
/** The same with half the output, which is the least that is worth sending. */
const LEAST = 7_100;

describe("model gateway", () => {
  test("a rate limit costs nothing and is retried", async () => {
    const s = setup([new ProviderError("429", "unbilled", true), reply('{"ok":true}')]);
    expect(await s.run()).toEqual({ ok: true });
    expect(s.budget.state).toMatchObject({ spentMicros: ACTUAL, reservedMicros: 0, unreconciledMicros: 0 });
  });
  test("a timeout may have been billed, so its reservation is kept", async () => {
    const s = setup([new ProviderError("timeout", "ambiguous", true), reply('{"ok":true}')]);
    await s.run();
    expect(s.budget.state).toMatchObject({ spentMicros: RESERVED + ACTUAL, unreconciledMicros: RESERVED });
  });
  test("retries stop sooner when they may cost money, and a bad key is not retried at all", async () => {
    for (const [billing, calls] of [
      ["unbilled", 6],
      ["ambiguous", 3],
    ] as const) {
      const limited = setup(Array.from({ length: 9 }, () => new ProviderError("529", billing, true)));
      await expect(limited.run()).rejects.toBeInstanceOf(ModelUnavailable);
      await Bun.sleep(30);
      expect(limited.calls()).toBe(calls);
    }
    const denied = setup([new ProviderError("401", "unbilled", false)]);
    await expect(denied.run()).rejects.toThrow("401");
    expect(denied.calls()).toBeLessThanOrEqual(1);
  });
  test("one malformed reply is recovered, two are not, and both are paid for", async () => {
    const once = setup([reply('{"ok":'), reply('{"ok":true}')]);
    expect(await once.run()).toEqual({ ok: true });
    expect(once.budget.state.spentMicros).toBe(2 * ACTUAL);
    const twice = setup([reply('{"ok":"yes"}'), reply("", "schema-failed"), reply('{"ok":true}')]);
    await expect(twice.run()).rejects.toBeInstanceOf(ModelUnavailable);
    expect(twice.calls()).toBe(2);
  });
  test("a truncated reply is not trusted, even when it parses", async () => {
    const s = setup([reply('{"ok":true}', "truncated"), reply('{"ok":true}', "truncated")]);
    await expect(s.run()).rejects.toThrow("usable");
    // The same limit would cut it off at the same place.
    expect(s.limits).toEqual([1000, 2000]);
  });
  test("a refusal is final", async () => {
    const s = setup([reply("", "refused")]);
    await expect(s.run()).rejects.toThrow("declined");
    expect(s.calls()).toBe(1);
  });
  test("without budget there is no request", async () => {
    const s = setup([reply('{"ok":true}')], LEAST - 1);
    await expect(s.run()).rejects.toThrow("budget");
    expect(s.calls()).toBe(0);
  });
  test("with a little less than the full budget, the output limit shrinks and the reservation still holds", async () => {
    for (const money of [RESERVED - 1, 9_000, LEAST]) {
      const s = setup([new ProviderError("timeout", "ambiguous", false)], money);
      await expect(s.run()).rejects.toBeInstanceOf(ModelUnavailable);
      expect(s.limits[0]!).toBeGreaterThanOrEqual(500);
      expect(s.limits[0]!).toBeLessThan(1000);
      expect(new PriceTable().worstCaseMicros(request.model, 1050, s.limits[0]!, false)).toBeLessThanOrEqual(money);
      expect(s.budget.state.spentMicros).toBeLessThanOrEqual(money);
    }
  });
});
