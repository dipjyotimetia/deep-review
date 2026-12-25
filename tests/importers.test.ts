import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config/load.ts";
import { loadCases, runCase, type EvalCase } from "../src/evals/harness.ts";
import { importBenchmark, type Lookup } from "../src/evals/importers.ts";
import { modelMatcher } from "../src/evals/matcher.ts";
import { ScriptedProvider } from "../src/evals/scripted.ts";
import type { ModelProvider } from "../src/models/provider.ts";

const [A, B, M] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
const lookup: Lookup = {
  pullRequest: async (repository, number) => ({ title: "t", body: `${repository}#${number}`, base: A, head: B }),
  mergeBase: async (repository) => {
    if (repository.includes("gone")) throw new Error("GitHub request failed (404)");
    return M;
  },
};
const signal = new AbortController().signal;
let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "deep-review-import-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));
const put = (path: string, value: unknown) =>
  Bun.write(join(dir, path), typeof value === "string" ? value : JSON.stringify(value));

test("ReviewBench: confirmed defects of the pull request, with positions", async () => {
  const pr = { pr_number: 5, base: A, head: B, title: "T", body: null, language: "Go" };
  await put("corpus/manifest.json", [
    { ...pr, nwo: "o/gone" },
    { ...pr, nwo: "o/r" },
  ]);
  const f = {
    file: "x.go",
    start_line: 3,
    end_line: 9,
    message: "breaks",
    tp_fp: "tp",
    severity: "high",
    scope: "introduced-by-pr",
  };
  await put(`golden/o_r_5-${B.slice(0, 8)}.json`, {
    findings: [f, { ...f, tp_fp: "fp" }, { ...f, scope: "pre-existing" }],
  });
  await put(`golden/o_gone_5-${B.slice(0, 8)}.json`, { findings: [] });
  const skipped: string[] = [];
  expect(await importBenchmark("reviewbench", dir, join(dir, "out"), 10, lookup, (id) => skipped.push(id))).toBe(1);
  expect(skipped).toHaveLength(1);
  expect(await loadCases(join(dir, "out"))).toMatchObject([
    {
      source: { repository: "review-bench/o_r", base: M, head: B },
      tags: ["reviewbench", "go"],
      defects: [{ path: "x.go", lines: [3, 9], severity: "high", note: "breaks" }],
    },
  ]);
});

test("Martian and SWE-PRBench", async () => {
  await put("offline/golden_comments/x.json", [
    { pr_title: "T", url: "https://github.com/o/r/pull/8", comments: [{ comment: "c", severity: "Critical" }] },
  ]);
  await put(
    "prs.jsonl",
    `${JSON.stringify({ task_id: "r__9", repo: "o/r", language: "Python", base_commit: A, head_commit: B })}\n`,
  );
  await put("annotations/r__9_human.json", {
    comments: [
      { body: "one", file: "a.py", line: 4, is_initiating_comment: true },
      { body: "reply", file: "a.py", line: 4, is_initiating_comment: false },
      { body: "general", file: null, line: null },
    ],
  });
  await importBenchmark("martian", dir, join(dir, "m"), 10, lookup, () => {});
  await importBenchmark("swe-prbench", dir, join(dir, "s"), 10, lookup, () => {});
  const [martian] = await loadCases(join(dir, "m"));
  expect(martian).toMatchObject({
    id: "o_r_8",
    source: { base: M, head: B },
    pullRequest: { title: "T", body: "o/r#8" },
    defects: [{ severity: "critical", note: "c" }],
  });
  expect(martian!.defects[0]!.lines).toBeUndefined();
  expect((await loadCases(join(dir, "s")))[0]!.defects).toMatchObject([
    { path: "a.py", lines: [4, 4], severity: "medium" },
    { note: "general" },
  ]);
});

test("a file in another format is refused", async () => {
  await put("corpus/manifest.json", [{ nope: 1 }]);
  await expect(importBenchmark("reviewbench", dir, dir, 1, lookup, () => {})).rejects.toThrow("expected format");
});

test("defects without a position are compared by a model, one to one", async () => {
  const [local] = (await loadCases("evals/cases")).filter((c) => c.id === "go-payment-idempotency");
  const c: EvalCase = {
    ...local!,
    defects: [
      { side: "RIGHT", severity: "high", note: "Payment can run twice" },
      { side: "RIGHT", severity: "low", note: "Something else" },
    ],
  };
  const reviewer = new ScriptedProvider(c.scripted);
  await expect(runCase(c, "full", reviewer, parseConfig(null), signal)).rejects.toThrow("takes a model");
  let asked = "";
  const judge: ModelProvider = {
    name: "matcher",
    countTokens: async () => 100,
    generate: async (r) => {
      asked = r.user;
      return {
        text: JSON.stringify({
          matches: [
            { comment: 0, defect: 0 },
            { comment: 0, defect: 1 },
            { comment: 7, defect: 1 },
          ],
        }),
        stop: "complete",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };
  const result = await runCase(c, "full", reviewer, parseConfig(null), signal, modelMatcher(judge, parseConfig(null)));
  expect(asked).toContain("[0] Payment can run twice");
  expect(result).toMatchObject({ truePositives: 1, falsePositives: 0, missed: [{ note: "Something else" }] });
});
