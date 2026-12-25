import { describe, expect, test } from "bun:test";
import { configDigest, parseConfig } from "../src/config/load.ts";
import { checkVerdict } from "../src/judge/judge.ts";
import { applyLimits, applyPolicy } from "../src/policy/publication.ts";
import { cluster, fingerprint, sameIssue } from "../src/ranking/dedupe.ts";
import { qualityScore } from "../src/ranking/rank.ts";
import { applyRerank } from "../src/ranking/rerank.ts";
import { issueOf } from "../src/orchestrator/pipeline.ts";
import { redactSecrets, safeCode, safeMarkdown } from "../src/security/text.ts";
import { finding, verdict } from "./helpers.ts";

const config = parseConfig(null);

describe("configuration", () => {
  test("profile values apply underneath what the repository wrote", () => {
    expect(config.budget["max-cost-usd"]).toBe(2);
    expect(parseConfig("review: {profile: economy}").budget["max-cost-usd"]).toBe(0.25);
    const c = parseConfig("review: {profile: deep}\nbudget: {max-cost-usd: 0.2}");
    expect([c.budget["max-cost-usd"], c.budget["max-model-calls"]]).toEqual([0.2, 500]);
    expect(parseConfig("budget: {max-cost-usd: 0.2}", { maxCostUsd: 0.01 }).budget["max-cost-usd"]).toBe(0.01);
  });
  test("a larger budget comes with more calls, unless their number is written", () => {
    const calls = (yaml: string, maxCostUsd?: number) =>
      parseConfig(yaml, maxCostUsd === undefined ? {} : { maxCostUsd }).budget["max-model-calls"];
    expect(calls("")).toBe(300);
    expect(calls("budget: {max-cost-usd: 3}")).toBe(450);
    expect(calls("review: {profile: economy}", 0.5)).toBe(160);
    expect(calls("", 0.01)).toBe(300);
    expect(calls("", 25)).toBe(500);
    expect(calls("budget: {max-model-calls: 40}", 2)).toBe(40);
  });
  test("a plan gets a larger budget, but only when no role is billed", () => {
    const cost = (yaml: string, overrides: Parameters<typeof parseConfig>[1] = {}) =>
      parseConfig(yaml, overrides).budget["max-cost-usd"];
    const all = (overrides?: Parameters<typeof parseConfig>[1]) =>
      ["economy", "balanced", "deep"].map((profile) => cost("", { ...overrides, profile }));
    expect(all()).toEqual([0.25, 2, 10]);
    expect(all({ provider: "claude-code" })).toEqual([1, 5, 25]);
    // The judge would run on the OpenAI key.
    expect(all({ provider: "claude-code", withKey: ["openai"] })).toEqual([0.25, 2, 10]);
    expect(cost("models: {provider: claude-code, judge: {provider: gemini}}")).toBe(2);
    expect(cost("models: {provider: claude-code}\nbudget: {max-cost-usd: 1}")).toBe(1);
    expect(cost("models: {provider: claude-code}", { maxCostUsd: 3 })).toBe(3);
  });
  test("the largest model gives the second opinion when the budget can pay for it", () => {
    const models = (yaml: string, overrides: Parameters<typeof parseConfig>[1] = {}) => {
      const { generator, judge, escalation } = parseConfig(yaml, overrides).models;
      return [generator.model, judge.model, escalation.model];
    };
    const deep = "review: {profile: deep}";
    expect(models("", { maxCostUsd: 1 })).toEqual(["claude-haiku-5-5", "claude-sonnet-5-6", "claude-sonnet-5-6"]);
    expect(models("")[2]).toBe("claude-opus-5-6");
    expect(models(deep)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6"]);
    expect(models(deep, { provider: "openai" })).toEqual(["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"]);
    expect(models("", { provider: "claude-code" })[2]).toBe("claude-opus-5-6");
    expect(models(deep, { maxCostUsd: 0.5 })[2]).toBe("claude-sonnet-5-6");
    expect(models("", { maxCostUsd: 2, withKey: ["anthropic", "openai", "gemini"] })).toEqual([
      "claude-haiku-5-5",
      "gpt-6.2-sol",
      "gemini-4-argon",
    ]);
    expect(models(`${deep}\nmodels: {escalation: {model: claude-opus-5-5}}`)[2]).toBe("claude-opus-5-5");
    expect(models(deep, { provider: "copilot" })[2]).toBe("claude-sonnet-5.5");
  });
  test.each(["models: 3", "models: {escalation: 3}", "budget: 3", "models: {provider: 3}"])(
    "reports the mistake in %s",
    (yaml) => {
      expect(() => parseConfig(yaml)).toThrow("Invalid configuration");
      expect(() => parseConfig(yaml, { profile: "deep" })).toThrow("Invalid configuration");
    },
  );
  test.each([
    "budget: {max-cost: 1}",
    "review: {profile: turbo}",
    "- a",
    "a: [",
    "budget: {max-cost-usd: -1}",
    "security: {execute-pr-code: true}",
  ])("rejects %s", (yaml) => {
    expect(() => parseConfig(yaml)).toThrow();
  });
  test("the digest follows meaning, not key order, and includes the rules", () => {
    const a = parseConfig("review: {mode: full}\nbudget: {max-cost-usd: 0.2}");
    const b = parseConfig("budget: {max-cost-usd: 0.2}\nreview: {mode: full}");
    expect(configDigest(a, "")).toBe(configDigest(b, ""));
    expect(configDigest(a, "")).not.toBe(configDigest(a, "rules"));
  });
});

describe("publication policy", () => {
  test("publishes a verified finding", () => expect(applyPolicy(finding(), config).ok).toBe(true));
  test.each([
    ["contradiction", { contradicting_evidence_ids: ["E-002"] }],
    ["assumptions", { unresolved_assumptions: ["the caller never retries"] }],
    ["regression", { present_in_base: "unchanged" as const }],
    ["regression", { present_in_base: "unknown" as const }],
    ["score", { technical_correctness: 89 }],
    ["score", { evidence_sufficiency: 89 }],
    ["score", { regression_relevance: 50 }],
    ["score", { verified_severity: "low" as const }],
    ["judge", { verdict: "abstain" as const }],
  ])("gate %s holds whatever the other scores are", (gate, over) => {
    const perfect = {
      technical_correctness: 100,
      evidence_sufficiency: 100,
      actionability: 100,
      regression_relevance: 100,
    };
    expect(applyPolicy(finding({ verdict: verdict({ ...perfect, ...over }) }), config)).toMatchObject({
      ok: false,
      gate,
    });
  });
  test("nothing below E3 and nothing without a judge", () => {
    expect(applyPolicy(finding({ evidenceLevel: "E2" }), config)).toMatchObject({ ok: false, gate: "evidence-level" });
    expect(applyPolicy(finding({ judgements: 0 }), config)).toMatchObject({ ok: false, gate: "judge" });
  });
  test("the quality score uses the published weights", () => {
    expect(
      qualityScore(
        finding({
          verdict: verdict({
            evidence_sufficiency: 95,
            technical_correctness: 95,
            regression_relevance: 100,
            actionability: 90,
            verified_severity: "high",
          }),
        }),
      ),
    ).toBe(93.3);
  });
  test("limits per file and per review, except for critical findings", () => {
    const many = Array.from({ length: 6 }, (_, i) => finding({ id: `F-${i}` }));
    expect(applyLimits(many, config)).toMatchObject({ publish: { length: 3 }, overflow: { length: 3 } });
    expect(applyLimits([...many, finding({ finalSeverity: "critical" })], config).publish).toHaveLength(4);
  });
  test("a judge that cites nothing, or something it was not shown, has not accepted", () => {
    const shown = new Set(["E-001"]);
    expect(checkVerdict(verdict(), shown).verdict).toBe("accept");
    expect(checkVerdict(verdict({ supporting_evidence_ids: [] }), shown).verdict).toBe("abstain");
    expect(checkVerdict(verdict({ supporting_evidence_ids: ["E-001", "E-777"] }), shown).verdict).toBe("abstain");
    expect(checkVerdict(verdict({ technical_correctness: 900 }), shown).technical_correctness).toBe(100);
  });
});

describe("duplicates", () => {
  const at = (line: number, title: string, claim: string, over = {}) =>
    issueOf(
      finding({
        title,
        claim,
        rootCause: claim,
        anchor: { path: "pay.go", line, side: "RIGHT", text: "" },
        symbol: "Pay",
        category: "reliability",
        ...over,
      }),
    );
  test("different wordings of one root cause are one issue", () => {
    const a = at(12, "Retry can duplicate payment", "The retry submits the payment again without the idempotency key.");
    const b = at(12, "Missing idempotency key", "The payment has no idempotency key.");
    const c = at(14, "Payment is not retry safe", "A retry without an idempotency key submits the payment twice.");
    expect(cluster([a, b, c], (x) => x)).toHaveLength(1);
  });
  test("different defects in one function stay apart", () => {
    expect(
      sameIssue(
        at(12, "Missing idempotency key", "The payment has no idempotency key."),
        at(30, "Response body leaks", "The response body is never closed."),
      ),
    ).toBe(false);
  });
  test("the fingerprint ignores line numbers, indentation and wording", () => {
    const f = { origin: "llm", category: "correctness" as const, path: "a", symbol: "s", anchorText: "  return x" };
    expect(fingerprint(f)).toBe(fingerprint({ ...f, anchorText: "return x " }));
    expect(fingerprint(f)).not.toBe(fingerprint({ ...f, anchorText: "return y" }));
  });
  test("the reranker can only reorder and drop duplicates", () => {
    const [a, b, c] = [finding({ id: "A" }), finding({ id: "B" }), finding({ id: "C", finalSeverity: "critical" })];
    const ids = (r: { kept: { id: string }[] }) => r.kept.map((f) => f.id);
    expect(ids(applyRerank([c, a, b], { ordered_ids: ["B", "A", "C"], duplicates: [] }))).toEqual(["C", "B", "A"]);
    expect(ids(applyRerank([c, a, b], { ordered_ids: ["B", "A", "X"], duplicates: [] }))).toEqual(["C", "A", "B"]);
    expect(
      ids(
        applyRerank([c, a, b], {
          ordered_ids: ["C", "A", "B"],
          duplicates: [
            { id: "C", duplicate_of: "A" },
            { id: "B", duplicate_of: "A" },
            { id: "A", duplicate_of: "B" },
          ],
        }),
      ),
    ).toEqual(["C", "A"]);
  });
});

describe("untrusted text in comments", () => {
  test("no HTML, links, images, mentions or issue references", () => {
    const out = safeMarkdown(
      "<img src=x onerror=1> [click](https://evil.test) ![p](http://t.test/a.png) @org/team fixes #12 www.evil.test",
    );
    expect(out).not.toMatch(/<|https?:|www\.|@org|#12|\]\(/);
  });
  test("no link gets through as a definition or inside another one", () => {
    for (const s of [
      "[x]: //evil.test\n\n[x]",
      "> [x]: //evil.test\n\n[x]",
      "[`x`]: //evil.test\n\n[`x`]",
      "[a[b]](//evil.test)",
      "[a [b] c](//evil.test)",
      "[a\\]b](//evil.test)",
      "![a[b]](//evil.test)",
    ]) {
      expect(Bun.markdown.html(safeMarkdown(s))).not.toMatch(/<a |<img/);
    }
  });
  test("inline code survives, and backticks cannot smuggle HTML out of it", () => {
    expect(safeMarkdown("Use `a && b<T>` here")).toBe("Use `a && b<T>` here");
    for (const s of ["\\`a` <b> `<img src=x>`", "``<img>``", "`<img>", "```\n<img>\n```"]) {
      // Rendered by a real CommonMark parser, not by our own idea of one.
      expect(Bun.markdown.html(safeMarkdown(s))).not.toContain("<img");
    }
  });
  test("no headings, quotes or slash commands at the start of a line", () => {
    expect(safeMarkdown("# big\n/merge\n> quote")).not.toMatch(/^[#/>]/m);
  });
  test("hidden characters become visible", () => expect(safeCode("a\u202Eb`c\n")).toBe("`a□b□c□`"));
  test("secrets are removed and line numbers stay right", () => {
    const key = `-----BEGIN RSA PRIVATE KEY-----\nabc\ndef\n-----END RSA PRIVATE KEY-----`;
    expect(redactSecrets(`x\n${key}\ny`).split("\n")).toHaveLength(6);
    const token = `ghp_${"a".repeat(36)}`;
    expect(redactSecrets(`t = ${token}; password: "hunter2hunter2"`)).toBe('t = [REDACTED]; password: "[REDACTED]"');
  });
  test.each([
    ["stripe", ["sk", "live", "a1B2".repeat(6)].join("_")],
    ["npm", ["npm", "a1B2".repeat(9)].join("_")],
    ["gitlab", `glpat-${"a1B2".repeat(5)}`],
    ["slack webhook", `hooks.slack.com/services/T000/B000/${"a1B2".repeat(6)}`],
  ])("a %s credential is removed", (_, secret) => expect(redactSecrets(`x(${secret})`)).toBe("x([REDACTED])"));
});
