import { afterAll, describe, expect, test } from "bun:test";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { anchorIsValid, resolveAnchor } from "../src/diff/anchor.ts";
import { parseDiff } from "../src/diff/parser.ts";
import { sha256 } from "../src/security/hash.ts";
import { GitRepo } from "../src/git/repo.ts";
import type { Evidence } from "../src/contracts.ts";
import { TestRepo, unit } from "./helpers.ts";

const repos: TestRepo[] = [];
afterAll(() => Promise.all(repos.map((r) => r.dispose())));
const create = async (files: Record<string, string>) => {
  const r = await TestRepo.create(files);
  repos.push(r);
  return r;
};

describe("diff parser on real git output", () => {
  test("lines that look like headers stay content", async () => {
    const r = await create({ "q.sql": "a\n-- old\nb\n" });
    const base = await r.git("rev-parse", "HEAD");
    const head = await r.commit({ "q.sql": "a\n++ new\nb\ndiff --git a/x b/x\n" });
    const [f, ...rest] = parseDiff(await (await GitRepo.local(r.path)).diff(base, head));
    expect(rest).toEqual([]);
    expect(
      f!.hunks[0]!.lines.filter((l) => l.type !== "context").map((l) => [l.type, l.oldLine, l.newLine, l.text]),
    ).toEqual([
      ["del", 2, null, "-- old"],
      ["add", null, 2, "++ new"],
      ["add", null, 4, "diff --git a/x b/x"],
    ]);
  });

  test("renames, deletions, spaces, quotes and missing final newlines", async () => {
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const r = await create({ "old.ts": body, "gone.ts": "x\n", 'we"ird é.ts': "1" });
    const base = await r.git("rev-parse", "HEAD");
    const head = await r.commit({
      "old.ts": null,
      "new name.ts": `${body}\nmore`,
      "gone.ts": null,
      'we"ird é.ts': "2",
    });
    const files = parseDiff(await (await GitRepo.local(r.path)).diff(base, head));
    expect(files.map((f) => [f.status, f.oldPath, f.newPath]).sort()).toEqual([
      ["deleted", "gone.ts", "gone.ts"],
      ["modified", 'we"ird é.ts', 'we"ird é.ts'],
      ["renamed", "old.ts", "new name.ts"],
    ]);
  });
});

describe("git reader", () => {
  test("a pull request cannot hide a file with .gitattributes", async () => {
    const r = await create({ "a.go": "package a\n" });
    const base = await r.git("rev-parse", "HEAD");
    const head = await r.commit({ ".gitattributes": "*.go binary\n", "a.go": "package b\n" });
    const file = parseDiff(await (await GitRepo.local(r.path)).diff(base, head)).find((f) => f.newPath === "a.go")!;
    expect(file.binary).toBe(false);
    expect(file.hunks).toHaveLength(1);
  });

  test("symlinks, unknown paths and traversal read as nothing", async () => {
    const r = await create({ "a.ts": "1\n" });
    await symlink("/etc/passwd", join(r.path, "link"));
    const head = await r.commit({});
    const repo = await GitRepo.local(r.path);
    expect(await repo.read(head, "a.ts")).toBe("1\n");
    for (const path of ["link", "../../etc/passwd", "/etc/passwd", "nope"])
      expect(await repo.read(head, path)).toBeNull();
  });

  test("grep finds whole words and ignores anything that is not an identifier", async () => {
    const r = await create({ "a.ts": "foo\nfoobar\nfoo()\n" });
    const repo = await GitRepo.local(r.path);
    const head = await repo.resolve("HEAD");
    expect(await repo.grep(head, ["foo", "--open-files-in-pager=sh"])).toEqual([
      { path: "a.ts", line: 1 },
      { path: "a.ts", line: 3 },
    ]);
    await expect(repo.resolve("--output=/tmp/x")).rejects.toThrow("Not a revision");
  });
});

describe("anchors", () => {
  const file = parseDiff(`diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,4 +1,4 @@
 function f(x) {
-  if (!x) return 0;
+  const y = x * 2;
   log(x);
 }
`)[0]!;
  const evidence = (revision: "base" | "head", content: string): Evidence => ({
    id: "E-001",
    kind: "change",
    path: "a.ts",
    revision,
    commitSha: "",
    startLine: 1,
    endLine: 4,
    symbol: "f",
    contentHash: sha256(content),
    content,
  });
  const head = evidence("head", "function f(x) {\n  const y = x * 2;\n  log(x);\n}");
  const base = evidence("base", "function f(x) {\n  if (!x) return 0;\n  log(x);\n}");
  const u = unit({
    headExtent: { start: 1, end: 4 },
    baseExtent: { start: 1, end: 4 },
    newRanges: [{ start: 2, end: 2 }],
    oldRanges: [{ start: 2, end: 2 }],
  });
  const resolve = (quote: string, e: Evidence) => resolveAnchor(quote, e, u, file, (s) => s);

  test("an added line goes on the right, a removed one on the left", () => {
    expect(resolve("const y = x * 2;", head)).toMatchObject({
      ok: true,
      remapped: false,
      anchor: { line: 2, side: "RIGHT" },
    });
    expect(resolve("   2 - |   if (!x) return 0;", base)).toMatchObject({
      ok: true,
      anchor: { line: 2, side: "LEFT" },
    });
  });
  test("an unchanged line moves to the change once, an invented one is refused", () => {
    expect(resolve("log(x);", head)).toMatchObject({ ok: true, remapped: true, anchor: { line: 2 } });
    expect(resolve("launchMissiles();", head)).toMatchObject({ ok: false });
    expect(resolve("", head)).toMatchObject({ ok: false });
  });
  test("validity is decided by the diff", () => {
    expect(anchorIsValid({ path: "a.ts", line: 2, side: "RIGHT", text: "" }, file)).toBe(true);
    expect(anchorIsValid({ path: "a.ts", line: 3, side: "RIGHT", text: "" }, file)).toBe(false);
    expect(anchorIsValid({ path: "b.ts", line: 2, side: "RIGHT", text: "" }, undefined)).toBe(false);
  });
});
