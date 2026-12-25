import { afterEach, describe, expect, test } from "bun:test";
import { ScriptedProvider } from "../src/evals/scripted.ts";
import { GitHubClient } from "../src/github/client.ts";
import { GitHubError } from "../src/github/port.ts";
import type { ReviewSnapshot, Evidence, WalkthroughReply } from "../src/contracts.ts";
import { ARTIFACT_NAME, renderWalkthrough } from "../src/walkthrough/render.ts";
import { needsExplaining, settle } from "../src/walkthrough/write.ts";
import { openPullRequest, TestRepo, unit } from "./helpers.ts";

const evidence = (id: string, over: Partial<Evidence> = {}): Evidence => ({
  id,
  kind: "change",
  path: "src/a.ts",
  revision: "head",
  commitSha: "",
  startLine: 1,
  endLine: 5,
  symbol: "load",
  contentHash: "",
  content: "const source = 1;",
  ...over,
});
const reply = (over: Partial<WalkthroughReply> = {}): WalkthroughReply => ({
  overview: "Rows now carry tags.",
  behaviour: [],
  stops: [{ title: "Reading", evidence_ids: ["E-001"], explanation: "The tags come in here.", check: "" }],
  flow: [],
  useful: true,
  ...over,
});
const snapshot = { headSha: "a".repeat(40), mergeBaseSha: "b".repeat(40) } as ReviewSnapshot;
const render = (r: WalkthroughReply, shown: Evidence[]) =>
  renderWalkthrough(settle(r, shown, 0)!, snapshot, "https://github.com/o/r");

describe("whether a change is explained", () => {
  const lines = (n: number) => Array.from({ length: n }, () => "x");
  test("a long or spread out one is, a small one is not", () => {
    expect(needsExplaining([unit({ addedLines: lines(150) })])).toBe(true);
    expect(needsExplaining(["a", "a", "b", "b"].map((path) => unit({ path, addedLines: lines(10) })))).toBe(true);
    expect(needsExplaining(["a", "a", "b", "b"].map((path) => unit({ path, addedLines: lines(2) })))).toBe(false);
    expect(needsExplaining([unit({ addedLines: lines(60) })])).toBe(false);
  });

  test("the model can say that it is not worth it, and a stop needs a real place", () => {
    const shown = [evidence("E-001")];
    expect(settle(reply({ useful: false }), shown, 0)).toBeNull();
    expect(
      settle(reply({ stops: [{ title: "x", evidence_ids: ["E-404"], explanation: "x", check: "" }] }), shown, 0),
    ).toBeNull();
    expect(settle(reply({ flow: [{ from: "E-001", to: "E-404", label: "x" }] }), shown, 0)?.flow).toEqual([]);
  });
});

describe("the document", () => {
  test("links to the commit it describes, and to the old one for removed code", () => {
    const text = render(
      reply({
        stops: [{ title: "Both", evidence_ids: ["E-001", "E-002"], explanation: "x", check: "Try an empty line." }],
      }),
      [evidence("E-001", { path: "src/a (1)/[id].ts" }), evidence("E-002", { revision: "base" })],
    );
    expect(text).toContain(`(https://github.com/o/r/blob/${"a".repeat(40)}/src/a%20%281%29/%5Bid%5D.ts#L1-L5)`);
    expect(text).toContain(`/blob/${"b".repeat(40)}/src/a.ts#L1-L5) (before this change)`);
    expect(text).toContain("**Check:** Try an empty line.");
    expect(text).not.toContain("const source");
  });

  test("draws the flow between places, with names from our own data", () => {
    const text = render(
      reply({
        flow: [
          { from: "E-001", to: "E-002", label: "tags" },
          { from: "E-001", to: "E-001", label: "itself" },
        ],
      }),
      [evidence("E-001"), evidence("E-002", { path: "src/b.ts", symbol: "show" })],
    );
    expect(text).toContain(
      '```mermaid\nflowchart LR\n  n1["load in a.ts"]\n  n2["show in b.ts"]\n  n1 -->|"tags"| n2\n```',
    );
  });

  test("text from a model cannot add links, HTML, mentions, cells or diagram syntax", () => {
    const bad = 'x"]\n```\n<img src=x> [go](https://evil.example) @octocat | y; click n1 "https://evil.example"';
    const text = render(
      reply({
        overview: bad,
        behaviour: [{ area: bad, before: "a \\| b", after: bad }],
        stops: [{ title: bad, evidence_ids: ["E-001"], explanation: bad, check: bad }],
        flow: [{ from: "E-001", to: "E-002", label: bad }],
      }),
      [evidence("E-001"), evidence("E-002", { path: 'src/"];evil.ts', symbol: "" })],
    );
    expect(text).not.toContain("evil.example)");
    expect(text).not.toContain("<img");
    expect(text).not.toMatch(/@octocat/);
    expect(text.match(/```/g)).toHaveLength(2);
    const diagram = /```mermaid\n([\s\S]*?)\n```/.exec(text)![1]!.split("\n");
    expect(diagram).toHaveLength(4);
    for (const line of diagram.slice(1)) expect(line).toMatch(/^ {2}n\d(\["[^"\];|]*"\]| -->\|"[^"\];|]*"\| n\d)$/);
    const row = text.split("\n").find((l) => l.includes("a \\| b"))!;
    expect(row.replaceAll("\\|", "").match(/\|/g)).toHaveLength(4);
  });
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f();
});

const functions = (names: string[]): string =>
  names
    .map(
      (n) =>
        `export function ${n}(a: number): number {\n  const b = a + 1;\n  const c = b * 2;\n  const d = c - a;\n  return d;\n}\n`,
    )
    .join("\n");

async function setup(
  config = "",
  head: Record<string, string> = {
    "src/a.ts": functions(["one", "two", "three", "four"]),
    "src/b.ts": functions(["five", "six", "seven", "eight"]),
  },
) {
  const repo = await TestRepo.create({ ".github/ai-review.yml": `verification: {type-analysis: false}\n${config}` });
  cleanup.push(repo.dispose);
  const provider = new ScriptedProvider([]);
  const { github, run } = await openPullRequest(repo, head, provider, "Add functions");
  const asked = () => provider.requests.filter((r) => r.task === "explain");
  return { repo, github, provider, run, asked };
}

describe("publishing it", () => {
  test("goes to the Artifacts tab for the reviewed commit, and the summary links to it", async () => {
    const { github, run } = await setup();
    const { report } = await run();
    expect(report.status).toBe("complete");
    expect(github.artifacts).toMatchObject([{ name: ARTIFACT_NAME, commitSha: github.pr.headSha }]);
    expect(github.artifacts[0]!.body).not.toContain("E-999");
    expect(github.comments[0]!.body).toContain("/pull/7/artifacts/4)");
    expect(JSON.stringify(report)).not.toContain("This is where the change continues");
  });

  test("after a push it still describes the whole pull request", async () => {
    const { repo, github, run, asked } = await setup();
    await run();
    github.pr.headSha = await repo.commit({ "src/c.ts": functions(["nine"]) });
    const { report } = await run();
    expect(report.coverage!.unitsUnchangedSinceLastReview).toBeGreaterThan(0);
    expect(github.artifacts.at(-1)!.commitSha).toBe(github.pr.headSha);
    for (const file of ["src/a.ts", "src/b.ts", "src/c.ts"]) expect(asked().at(-1)!.user).toContain(`path="${file}"`);
  });

  test("a small change and a setting of off ask no model, and always does", async () => {
    const small = { "src/a.ts": functions(["one"]) };
    const [plain, off, always] = await Promise.all([
      setup("", small),
      setup("publication: {walkthrough: off}\n"),
      setup("publication: {walkthrough: always}\n", small),
    ]);
    await Promise.all([plain.run(), off.run(), always.run()]);
    expect([plain, off, always].map((s) => [s.asked().length, s.github.artifacts.length])).toEqual([
      [0, 0],
      [0, 0],
      [1, 1],
    ]);
  });

  test("the findings are out before it is written, and survive whatever goes wrong with it", async () => {
    const { github, provider, run } = await setup();
    const reply = provider.generate.bind(provider);
    let summaries = -1;
    provider.generate = async (request, signal) => {
      if (request.task !== "explain") return reply(request, signal);
      // A push that arrives now no longer throws the review away.
      summaries = github.comments.length;
      github.pr.headSha = "f".repeat(40);
      throw new Error("a bug");
    };
    expect((await run()).report.status).toBe("complete");
    // The verdict does not wait for the explanation either.
    expect(summaries).toBe(1);
    expect(github.comments).toHaveLength(1);
  });

  test("a dry run writes nothing but returns the text", async () => {
    const { github, run } = await setup();
    expect((await run({ dryRun: true })).walkthrough).toContain("# Walkthrough");
    expect(github.artifacts).toHaveLength(0);
  });

  test("the review does not depend on GitHub having artifacts, or on money being left", async () => {
    const without = await setup();
    without.github.hasArtifacts = false;
    expect((await without.run()).report.status).toBe("complete");
    expect(without.github.comments[0]!.body).not.toContain("walkthrough");
    // One call to review, none left to explain. That is no fault of the review.
    const poor = await setup("budget: {max-model-calls: 1}\n");
    const { report, walkthrough } = await poor.run();
    expect(poor.asked()).toHaveLength(0);
    expect(report).toMatchObject({ status: "complete", budget: { refusedRequests: 0 } });
    expect(walkthrough).toBeNull();
    expect(poor.github.comments).toHaveLength(1);
  });
});

test("the request matches GitHub's documentation, and a refusal is not repeated", async () => {
  const seen: { method: string; path: string; body: unknown }[] = [];
  let status = 201;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      seen.push({ method: req.method, path: new URL(req.url).pathname, body: await req.json() });
      return Response.json({ id: 99, number: 3 }, { status });
    },
  });
  cleanup.push(async () => void (await server.stop(true)));
  const client = new GitHubClient("t", "o/r", 7, `http://localhost:${server.port}`);
  expect(await client.putArtifact(ARTIFACT_NAME, "text", "c".repeat(40))).toBe(3);
  expect(seen).toEqual([
    {
      method: "PUT",
      path: "/repos/o/r/pulls/7/artifacts/Deep%20Review%20Walkthrough",
      body: { type: "generic", body: "text", commit_oid: "c".repeat(40) },
    },
  ]);
  status = 404;
  await expect(client.putArtifact(ARTIFACT_NAME, "text", "c".repeat(40))).rejects.toBeInstanceOf(GitHubError);
  expect(seen).toHaveLength(2);
});
