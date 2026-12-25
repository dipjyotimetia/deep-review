import { describe, expect, test } from "bun:test";
import { assessRisk, HIGH_RISK, isComment } from "../src/analysis/risk.ts";
import { analyseUnit } from "../src/analysis/static.ts";
import { enclosing, extractSymbols } from "../src/analysis/symbols.ts";
import { GitRepo } from "../src/git/repo.ts";
import { bm25 } from "../src/retrieval/bm25.ts";
import { WordIndex } from "../src/retrieval/word-index.ts";
import { TestRepo, unit } from "./helpers.ts";

const names = async (source: string, language: string) =>
  (await extractSymbols(source, language)).map((s) => `${s.qualified}:${s.range.start}-${s.range.end}`);

describe("symbols", () => {
  test.each([
    ["go", "package a\ntype T struct{}\nfunc (t *T) Run() {\n}\nfunc main() {}\n", ["T:2-2", "T.Run:3-4", "main:5-5"]],
    [
      "typescript",
      "class A {\n  run() {\n    const x = 1;\n  }\n}\nexport const f = () => {\n};\nconst LIMIT = 3;\n",
      ["A:1-5", "A.run:2-4", "f:6-7", "LIMIT:8-8"],
    ],
    ["tsx", "export function App() {\n  return <p/>;\n}\n", ["App:1-3"]],
    ["python", "class A:\n    def run(self):\n        pass\n", ["A:1-3", "A.run:2-3"]],
    ["rust", "struct S;\nimpl S {\n  fn run(&self) {}\n}\n", ["S:1-1", "S:2-4", "S.run:3-3"]],
    ["java", "class A {\n  void run() {}\n}\n", ["A:1-3", "A.run:2-2"]],
    ["protobuf", "message A {\n  message B {\n  }\n  int32 x = 1;\n}\n", ["A:1-5", "A.B:2-3"]],
    ["terraform", 'resource "aws_s3_bucket" "logs" {\n  a = {\n  }\n}\n', ["aws_s3_bucket.logs:1-4"]],
  ])("%s", async (language, source, expected) => {
    expect(await names(source, language)).toEqual(expected);
  });

  test("the innermost definition wins", async () => {
    expect(
      enclosing(await extractSymbols("class A:\n    def run(self):\n        pass\n", "python"), 3)?.qualified,
    ).toBe("A.run");
  });

  test("hostile nesting and broken syntax do not crash", async () => {
    await extractSymbols("(".repeat(50_000), "typescript");
    await extractSymbols("func {{{ \u0000 ]]", "go");
    expect(await names("func ok() {}", "go")).toEqual(["ok:1-1"]);
  });
});

describe("risk", () => {
  const risk = (over: Partial<Parameters<typeof assessRisk>[0]>) =>
    assessRisk({ path: "a.go", language: "go", addedLines: [], removedLines: [], isTest: false, ...over });
  test.each([
    ["removed lock", { removedLines: ["\tc.mu.Lock()"] }],
    ["removed error check", { removedLines: ["\tif err != nil {"] }],
    ["money", { addedLines: ["return retryCharge(ctx, id)"] }],
    ["permission check", { removedLines: ["if !user.IsAdmin {"] }],
    ["migration", { language: "sql", addedLines: ["ALTER TABLE t DROP COLUMN x;"] }],
    ["proto", { language: "protobuf", addedLines: ["int32 a = 3;"] }],
  ])("%s is high risk", (_, over) => expect(risk(over).score).toBeGreaterThanOrEqual(HIGH_RISK));
  test.each([
    ["rename", { addedLines: ["total := a + b"], removedLines: ["sum := a + b"] }],
    ["author field", { addedLines: ["book.Author = name"] }],
    ["comment", { addedLines: ["// check the permission first"] }],
    ["guard that only moved", { addedLines: ["  if err != nil {"], removedLines: ["if err != nil {"] }],
    ["test file", { isTest: true, addedLines: ["charge(payment)"] }],
  ])("%s is not", (_, over) => expect(risk(over).score).toBeLessThan(HIGH_RISK));
});

describe("comments", () => {
  test.each([
    ["  *p = 0;", "c"],
    ["#admin = true;", "javascript"],
    ["-- x;", "javascript"],
    ["// @ts-ignore", "typescript"],
    ["x = eval(y)  # noqa", "python"],
    ["/* note */ run();", "typescript"],
    ["   * 2 + tax", "typescript"],
  ])("%s is code in %s", (line, language) => expect(isComment(line, language)).toBe(false));
  test.each([
    ["// Opens the file", "go"],
    ["# Opens the file", "python"],
    ["-- Opens the file", "sql"],
    ["  * Opens the file.", "java"],
    ["  * @param name of the file", "java"],
    ["  */", "java"],
  ])("%s is none in %s", (line, language) => expect(isComment(line, language)).toBe(true));
});

describe("static rules", () => {
  const run = (path: string, language: string, addedLines: string[], removedLines: string[] = []) =>
    analyseUnit(unit({ path, language, addedLines, removedLines }), {
      unitId: "U-001",
      truncated: false,
      context: [],
      change: [
        {
          id: "E-001",
          kind: "change",
          path,
          revision: "head",
          commitSha: "",
          startLine: 1,
          endLine: 9,
          symbol: "",
          contentHash: "",
          content: addedLines.join("\n"),
        },
      ],
    }).map((f) => f.origin);

  test("fire on new lines only", () => {
    expect(run("a.py", "python", ["r = get(url, verify=False)"])).toEqual(["python/tls-skip-verify"]);
    expect(run("a.py", "python", ["    r = get(url, verify=False)"], ["r = get(url, verify=False)"])).toEqual([]);
    expect(run("a.md", "markdown", ["<<<<<<< HEAD"])).toEqual(["generic/merge-conflict"]);
  });
  test("respect safe forms", () => {
    expect(run("db/migrations/1.sql", "sql", ["ALTER TABLE t ADD COLUMN x INT NOT NULL DEFAULT 0;"])).toEqual([]);
    expect(run("db/migrations/1.sql", "sql", ["CREATE INDEX CONCURRENTLY i ON t (x);"])).toEqual([]);
    expect(run("a.py", "python", ["yaml.load(f, Loader=yaml.SafeLoader)"])).toEqual([]);
    expect(run(".github/workflows/a.yml", "yaml", ["  TITLE_LEN: ${{ github.event.issue.number }}"])).toEqual([]);
  });
  test("a safe form somewhere else does not turn a rule off", () => {
    const unsafe = "ALTER TABLE t ADD COLUMN x INT NOT NULL;";
    expect(run("db/migrations/1.sql", "sql", [unsafe, "", "", "-- DEFAULT"])).toEqual(["sql/not-null-without-default"]);
    expect(run("a.sql", "sql", ["DELETE FROM t;", "DELETE FROM u WHERE id = 1;"])).toEqual(["sql/unbounded-write"]);
  });
  test("text that is displayed in another order is found, and right-to-left languages are not", () => {
    expect(run("a.ts", "typescript", ["const a = '\u202E' + b;"])).toEqual(["generic/hidden-direction"]);
    expect(run("a.ts", "typescript", ["const a = '\u05E9\u05DC\u05D5\u05DD';"])).toEqual([]);
  });
  test("a credential is found once, and not when it is a placeholder or was there before", () => {
    const line = `const k = "ghp_${"aB3dE5gH7j".repeat(3)}K9mN1p";`;
    expect(run("a.ts", "typescript", [line, line])).toEqual(["generic/credential"]);
    expect(run("a.ts", "typescript", [`  ${line}`], [line])).toEqual([]);
    expect(run("a.ts", "typescript", [`const k = "ghp_${"a1".repeat(18)}";`])).toEqual([]);
    expect(run("a.md", "markdown", [`-----BEGIN ${"PRIVATE"} KEY----- (example)`])).toEqual([]);
  });
});

test("bm25 prefers the document that shares rare terms", () => {
  const [a, b, c] = bm25("retryCharge idempotency", [
    "func retryCharge(idempotencyKey)",
    "func render(page)",
    "func charge(page)",
  ]);
  expect(a).toBe(1);
  expect(b).toBe(0);
  expect(c!).toBeLessThan(1);
});

test("the word index finds whole identifiers in code, from one bulk read", async () => {
  const source = await TestRepo.create({
    "src/a.ts": "export function charge() {}\n\n// é charge twice: charge\n",
    "src/b.ts": "recharge();\r\ncharge();\n",
    "vendor/c.ts": "charge();\n",
    "notes.md": "charge\n",
    "empty.ts": "",
    "binary.ts": "charge\0",
  });
  try {
    const repo = await GitRepo.local(source.path);
    const sha = await source.git("rev-parse", "HEAD");
    const index = await WordIndex.build(repo, sha, ["src/b.ts"], (path) => path.startsWith("vendor/"));
    // The changed file comes first.
    expect(index.find(["charge", "missing"])).toEqual([
      { path: "src/b.ts", line: 2 },
      { path: "src/a.ts", line: 1 },
      { path: "src/a.ts", line: 3 },
    ]);
    expect(await repo.read(sha, "src/a.ts")).toBe("export function charge() {}\n\n// é charge twice: charge\n");
  } finally {
    await source.dispose();
  }
});
