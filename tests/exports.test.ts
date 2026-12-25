import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linterFindings, readSarif } from "../src/report/sarif-import.ts";
import { toSarif } from "../src/report/sarif.ts";
import { exportOtlp, otlpTarget } from "../src/telemetry/otlp.ts";
import { buildReport } from "../src/telemetry/report.ts";
import { Telemetry } from "../src/telemetry/telemetry.ts";
import { finding, unit } from "./helpers.ts";

test("SARIF points at the verified line and leaves out what a scanner cannot place", () => {
  const removed = finding({
    category: "security",
    finalSeverity: "medium",
    claim: "key sk-ant-abcdefghijklmnop",
    anchor: { path: "a b.ts", line: 3, side: "LEFT", text: "check()" },
  });
  const { runs } = toSarif([finding(), removed], "f".repeat(40)) as any;
  expect(runs[0].results[0]).toMatchObject({
    ruleId: "deep-review/correctness",
    ruleIndex: 0,
    level: "error",
    locations: [{ physicalLocation: { artifactLocation: { uri: "a.ts" }, region: { startLine: 10 } } }],
    partialFingerprints: { "deepReview/v1": "0".repeat(32) },
  });
  expect(runs[0].results[1]).toMatchObject({
    ruleIndex: 1,
    level: "warning",
    locations: [{ physicalLocation: { artifactLocation: { uri: "a%20b.ts" } } }],
  });
  expect(runs[0].results[1].locations[0].physicalLocation).not.toHaveProperty("region");
  expect(JSON.stringify(runs)).not.toContain("sk-ant-");
});

test("telemetry is only sent when the workflow names a collector, and a broken one is reported", async () => {
  expect(otlpTarget({})).toBeNull();
  const seen: { path: string; key: string | null; body: any }[] = [];
  let status = 200;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      seen.push({ path: new URL(req.url).pathname, key: req.headers.get("x-key"), body: await req.json() });
      return new Response("{}", { status });
    },
  });
  const target = otlpTarget({
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://localhost:${server.port}/`,
    OTEL_EXPORTER_OTLP_HEADERS: "x-key=a%3Db,other=1",
  })!;
  const telemetry = new Telemetry("error");
  await telemetry.span("review.run", () => telemetry.span("diff.parse", () => Bun.sleep(3)));
  telemetry.count("review_x_total", 2);
  const report = buildReport("complete", [], telemetry);
  expect(await exportOtlp(report, target)).toBeNull();
  const traces = seen.find((s) => s.path === "/v1/traces")!;
  expect(traces.key).toBe("a=b");
  const spans = traces.body.resourceSpans[0].scopeSpans[0].spans;
  const run = spans.find((s: any) => s.name === "review.run");
  expect(spans[0]).toMatchObject({
    name: "review",
    traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    startTimeUnixNano: expect.stringMatching(/^\d{19}$/),
  });
  expect(run.parentSpanId).toBe(spans[0].spanId);
  expect(spans.find((s: any) => s.name === "diff.parse").parentSpanId).toBe(run.spanId);
  const metrics = seen.find((s) => s.path === "/v1/metrics")!.body.resourceMetrics[0].scopeMetrics[0].metrics;
  expect(metrics.find((m: any) => m.name === "review_x_total")).toMatchObject({
    sum: { isMonotonic: true, dataPoints: [{ asDouble: 2 }] },
  });
  status = 500;
  expect(await exportOtlp(report, target)).toContain("500");
  await server.stop(true);
});

test("results of other linters become hypotheses on changed lines only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deep-review-sarif-"));
  const result = (uri: string, startLine: number, over = {}) => ({
    ruleId: "no unsafe<b>",
    level: "error",
    message: { text: "Bad\n thing" },
    locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine } } }],
    ...over,
  });
  const run = (results: object[]) => ({ version: "2.1.0", runs: [{ tool: { driver: { name: "My Tool" } }, results }] });
  await Bun.write(
    join(dir, "a.sarif"),
    JSON.stringify(
      run([
        result("a.ts", 10),
        result("file:///home/runner/work/r/r/a.ts", 10),
        result("a.ts", 99),
        result("b.ts", 10),
        result("a.ts", 10, { suppressions: [{ kind: "inSource" }] }),
      ]),
    ),
  );
  await Bun.write(join(dir, "notes.txt"), "not sarif");
  const units = [unit({ path: "a.ts", newRanges: [{ start: 10, end: 10 }] })];
  const evidence = {
    id: "E-001",
    kind: "change",
    path: "a.ts",
    revision: "head",
    commitSha: "",
    startLine: 9,
    endLine: 11,
    symbol: "",
    contentHash: "",
    content: "one\n  two();\nthree",
  } as const;
  const bundles = new Map([
    [units[0]!.id, { unitId: units[0]!.id, change: [evidence], context: [], truncated: false }],
  ]);
  const { found } = linterFindings(await readSarif([dir]), units, bundles);
  expect(found).toHaveLength(2);
  expect(found[0]).toMatchObject({
    origin: "linter/My-Tool/no-unsafe-b-",
    deterministicProof: false,
    claim: "Bad thing",
    severity: "high",
    anchorQuote: "  two();",
  });
  await Bun.write(join(dir, "b.sarif"), "{}");
  await expect(readSarif([dir])).rejects.toThrow("could not be read");
  await rm(dir, { recursive: true });
});

test("the worst results of other tools are judged first, and what is left out is counted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deep-review-sarif-"));
  const units = [unit({ path: "a.ts", newRanges: [{ start: 1, end: 200 }] })];
  const lines = Array.from({ length: 200 }, (_, i) => `line${i + 1}();`);
  const result = (ruleId: string, startLine: number) => ({
    ruleId,
    level: "note",
    message: { text: `${ruleId} ${startLine}` },
    locations: [{ physicalLocation: { artifactLocation: { uri: "a.ts" }, region: { startLine } } }],
  });
  const rules = [{ id: "injection", properties: { "security-severity": "9.8", tags: ["security"] } }];
  const results = [...Array.from({ length: 30 }, (_, i) => result("minor", i + 1)), result("injection", 100)];
  await Bun.write(
    join(dir, "a.sarif"),
    JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "T", rules } }, results }] }),
  );
  const evidence = {
    id: "E-001",
    kind: "change",
    path: "a.ts",
    revision: "head",
    commitSha: "",
    startLine: 1,
    endLine: 200,
    symbol: "",
    contentHash: "",
    content: lines.join("\n"),
  } as const;
  const bundles = new Map([
    [units[0]!.id, { unitId: units[0]!.id, change: [evidence], context: [], truncated: false }],
  ]);
  const { found, left } = linterFindings(await readSarif([dir]), units, bundles);
  expect(found[0]).toMatchObject({ severity: "critical", category: "security", anchorQuote: "line100();" });
  expect(found).toHaveLength(20);
  expect(left).toBe(11);
});
