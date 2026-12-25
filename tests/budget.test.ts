import { describe, expect, test } from "bun:test";
import { BudgetController, BudgetExhausted, type Reservation } from "../src/budget/controller.ts";
import { PriceTable } from "../src/budget/pricing.ts";

const controller = (over = {}) =>
  new BudgetController({
    maxCostMicros: 1000,
    discoveryCostMicros: 600,
    maxModelCalls: 100,
    maxEscalations: 1,
    maxConcurrentCalls: 10,
    ...over,
  });

describe("budget", () => {
  test("never holds more than the limit, whatever the order of events", async () => {
    const b = controller({ maxModelCalls: 10_000 });
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const check = () => expect(b.state.spentMicros + b.state.reservedMicros).toBeLessThanOrEqual(1000);
    const one = async () => {
      let r: Reservation;
      try {
        const wanted = Math.floor(random() * 200);
        const least = random() < 0.5 ? wanted : Math.floor(wanted / 2);
        r = await b.reserve(wanted, random() < 0.5 ? "discovery" : "judgement", undefined, least);
        expect(r.micros).toBeGreaterThanOrEqual(least);
        expect(r.micros).toBeLessThanOrEqual(wanted);
      } catch (e) {
        expect(e).toBeInstanceOf(BudgetExhausted);
        return;
      }
      check();
      await Promise.resolve();
      const roll = random();
      if (roll < 0.6) b.settle(r, Math.floor(r.micros * random() * 0.3));
      else if (roll < 0.9) b.cancel(r);
      else b.retain(r);
      check();
    };
    await Promise.all(Array.from({ length: 500 }, one));
    expect(b.state.reservedMicros).toBe(0);
    expect(b.state.reservationOverruns).toBe(0);
  });

  test("waits for money that is only tied up, and refuses what can never fit", async () => {
    const b = controller();
    const first = await b.reserve(900, "judgement");
    const second = b.reserve(500, "judgement");
    expect(await Promise.race([second.then(() => "granted"), Bun.sleep(5).then(() => "waiting")])).toBe("waiting");
    b.settle(first, 100);
    expect((await second).micros).toBe(500);
    await expect(b.reserve(901, "judgement")).rejects.toBeInstanceOf(BudgetExhausted);
  });

  test("a waiting request is refused once the money is really gone", async () => {
    const b = controller();
    const first = await b.reserve(900, "judgement");
    const second = b.reserve(500, "judgement");
    b.retain(first);
    await expect(second).rejects.toBeInstanceOf(BudgetExhausted);
    expect(b.state).toMatchObject({ spentMicros: 900, unreconciledMicros: 900 });
  });

  test("a request that accepts less gets what is left, after the running ones have settled", async () => {
    const b = controller();
    const first = await b.reserve(900, "judgement");
    const second = b.reserve(500, "judgement", undefined, 250);
    expect(await Promise.race([second.then(() => "granted"), Bun.sleep(5).then(() => "waiting")])).toBe("waiting");
    b.settle(first, 700);
    expect((await second).micros).toBe(300);
    await expect(b.reserve(500, "judgement", undefined, 301)).rejects.toBeInstanceOf(BudgetExhausted);
  });

  test("discovery cannot spend what judging needs", async () => {
    const b = controller();
    b.settle(await b.reserve(600, "discovery"), 600);
    await expect(b.reserve(1, "discovery")).rejects.toThrow("discovery-cost");
    expect((await b.reserve(400, "judgement")).micros).toBe(400);
  });

  test("limits calls, concurrency and escalations", async () => {
    const b = controller({ maxModelCalls: 2, maxConcurrentCalls: 1 });
    const first = await b.reserve(1, "judgement");
    const second = b.reserve(1, "judgement");
    expect(b.state.calls).toBe(1);
    b.cancel(first);
    b.cancel(await second);
    await expect(b.reserve(1, "judgement")).rejects.toThrow("calls");
    expect([b.tryEscalate(), b.tryEscalate()]).toEqual([true, false]);
  });

  test("an aborted wait does not leave a reservation behind", async () => {
    const b = controller();
    const first = await b.reserve(900, "judgement");
    const abort = new AbortController();
    const second = b.reserve(500, "judgement", abort.signal);
    abort.abort(new Error("stop"));
    await expect(second).rejects.toThrow("stop");
    b.cancel(first);
    expect(b.state.reservedMicros).toBe(0);
  });

  test("a reservation closes once", async () => {
    const b = controller();
    const r = await b.reserve(1, "judgement");
    b.cancel(r);
    expect(() => b.settle(r, 1)).toThrow();
  });
});

describe("pricing", () => {
  const prices = new PriceTable();
  const usage = (input: number, output: number, cacheRead = 0) => ({ input, output, cacheRead, cacheWrite: 0 });

  test("matches the published rates", () => {
    expect(prices.costMicros("claude-haiku-5-5", usage(60_000, 4_000))).toBe(8_000);
    expect(prices.costMicros("claude-sonnet-5-6", usage(15_000, 1_000))).toBe(40_000);
  });

  test("the long prompt rate covers the whole request, cached tokens included", () => {
    expect(prices.costMicros("claude-haiku-5-5", usage(100_000, 0))).toBe(10_000);
    expect(prices.costMicros("claude-haiku-5-5", usage(100_001, 0))).toBe(50_001);
    expect(prices.costMicros("claude-haiku-5-5", usage(1_000, 0, 100_000))).toBe(5_500);
  });

  test("the worst case covers cache writes", () => {
    expect(prices.worstCaseMicros("claude-sonnet-5-6", 1000, 100, true)).toBe(3_500);
  });

  test("a model without a price is refused", () => {
    expect(() => prices.costMicros("mystery", usage(1, 1))).toThrow("No price");
    expect(new PriceTable({ mystery: { input: 1, output: 2 } }).costMicros("mystery", usage(1000, 1000))).toBe(3_000);
  });
});
