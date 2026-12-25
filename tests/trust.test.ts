import { afterEach, describe, expect, test } from "bun:test";
import { parseConfig } from "../src/config/load.ts";
import type { Severity } from "../src/contracts.ts";
import { ScriptedProvider, type ScriptedFinding } from "../src/evals/scripted.ts";
import { ProviderError, type ModelProvider } from "../src/models/provider.ts";
import { gateOf } from "../src/policy/gate.ts";
import { openPullRequest, TestRepo, type Files } from "./helpers.ts";

/** Each test is a way in which something serious got past a review that called itself complete. */

const SETTINGS = "verification: {type-analysis: false}\n";
const BASE = "export function open(user: any, id: string) {\n  return user.can(id) && load(id);\n}\n";
const HEAD = BASE.replace("user.can(id) && ", "");
const HOLE: ScriptedFinding = {
  title: "Any user can open any record",
  claim: "The check of the user's rights was removed.",
  category: "security",
  severity: "critical",
  anchor: { path: "src/open.ts", quote: "return load(id);" },
  verdict: { verified_severity: "critical" },
};

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f();
});

async function setup(findings: ScriptedFinding[], head: Files = {}, base: Files = {}) {
  const repo = await TestRepo.create({ "src/open.ts": BASE, ".github/ai-review.yml": SETTINGS, ...base });
  cleanup.push(repo.dispose);
  const provider = new ScriptedProvider(findings);
  const { github, run } = await openPullRequest(repo, { "src/open.ts": HEAD, ...head }, provider, "Safe refactoring");
  const push = async (files: Files) => {
    provider.requests.length = 0;
    github.pr.headSha = await repo.commit(files);
    return run();
  };
  const tasks = () => provider.requests.map((r) => r.task);
  return { repo, provider, github, run, push, tasks };
}

const reject = { verdict: "reject" as const, decision_reason: "The caller checks it." };

describe("a serious finding that is not settled goes to a person", () => {
  const cases: [string, ScriptedFinding][] = [
    ["the second judge disagrees", { ...HOLE, secondVerdict: reject }],
    ["only the second judge believes it", { ...HOLE, verdict: { ...HOLE.verdict, ...reject }, secondVerdict: {} }],
    ["the judge cannot tell", { ...HOLE, verdict: { verdict: "abstain", verified_severity: "critical" } }],
    ["its evidence is one point short", { ...HOLE, verdict: { ...HOLE.verdict, evidence_sufficiency: 89 } }],
    ["an assumption is open", { ...HOLE, verdict: { ...HOLE.verdict, unresolved_assumptions: ["load() is public"] } }],
  ];
  test.each(cases)("when %s", async (_, finding) => {
    const { github, run } = await setup([finding]);
    const { report } = await run();
    expect(report.findings).toMatchObject({ published: 0, unconfirmed: 1 });
    expect(github.inline).toHaveLength(1);
    expect(github.inline[0]!.body).toContain("**Unconfirmed, critical: Any user can open any record**");
    expect(report.gate).toMatchObject({ passed: false, reasons: [expect.stringContaining("1 of them unconfirmed")] });
  });

  test("when the judge cannot tell, whatever it says about the severity", async () => {
    const { run } = await setup([{ ...HOLE, verdict: { verdict: "abstain", verified_severity: "medium" } }]);
    expect((await run()).report).toMatchObject({ findings: { unconfirmed: 1 }, gate: { passed: false } });
  });

  test("and with no comments allowed, the summary lists it", async () => {
    const settings = `${SETTINGS}publication: {max-unconfirmed: 0}\n`;
    const { github, run } = await setup(
      [{ ...HOLE, secondVerdict: reject }],
      {},
      { ".github/ai-review.yml": settings },
    );
    const { report, sarif } = await run();
    expect(github.inline).toHaveLength(0);
    expect(github.comments[0]!.body).toContain("**Unconfirmed, critical: Any user can open any record**");
    expect(report.gate!.passed).toBe(false);
    expect(JSON.stringify(sarif)).not.toContain("Any user can open");
  });

  test("but not when two judges turn it down, and not for something minor", async () => {
    const down = await setup([{ ...HOLE, verdict: { ...HOLE.verdict, ...reject }, secondVerdict: reject }]);
    expect((await down.run()).report).toMatchObject({ findings: { unconfirmed: 0 }, gate: { passed: true } });
    expect(down.tasks()).toContain("second-judge");
    const minor = await setup([
      { ...HOLE, severity: "low", verdict: { verdict: "abstain", verified_severity: "low" } },
    ]);
    await minor.run();
    expect(minor.github.inline).toHaveLength(0);
    expect(minor.tasks()).not.toContain("second-judge");
  });

  test("the comments are limited, and the summary lists the rest", async () => {
    const settings = `${SETTINGS}publication: {max-unconfirmed: 1}\n`;
    const other: ScriptedFinding = {
      ...HOLE,
      title: "Deletes run without a check",
      claim: "Nobody asks who wants to delete.",
      anchor: { path: "src/remove.ts", quote: "return drop(id);" },
    };
    const { github, run } = await setup(
      [HOLE, other].map((f) => ({ ...f, secondVerdict: reject })),
      { "src/remove.ts": "export function remove(id: string) {\n  return drop(id);\n}\n" },
      { ".github/ai-review.yml": settings },
    );
    const { report } = await run();
    expect(github.inline).toHaveLength(1);
    expect(github.comments[0]!.body).toContain("1 more finding(s) went over the comment limit");
    expect(report.gate!.reasons[0]).toContain("2 critical findings are open");
    // The same commit gives the same answer, although nothing is reviewed again.
    expect((await run()).report).toMatchObject({
      status: "skipped",
      gate: { passed: false, reasons: [expect.stringContaining("2 critical findings are open")] },
    });
  });

  test("what one judge alone turned down is not remembered as wrong", async () => {
    const { repo, github, provider, run, tasks } = await setup(
      [{ ...HOLE, verdict: { ...HOLE.verdict, ...reject } }],
      {},
      { ".github/ai-review.yml": "verification: {type-analysis: false}\nbudget: {max-escalations: 0}\n" },
    );
    // Without a second look, a person gets it.
    expect((await run()).report.findings!.unconfirmed).toBe(1);
    expect(tasks()).not.toContain("second-judge");
    github.inline = [];
    provider.requests.length = 0;
    // After a rebase the same code is read again.
    await repo.git("checkout", "-q", "main");
    github.pr.baseSha = await repo.commit({ "other.txt": "x\n" });
    await repo.git("checkout", "-q", "feature");
    await repo.git("rebase", "-q", "main");
    github.pr.headSha = await repo.git("rev-parse", "HEAD");
    await run();
    expect(tasks()).toContain("judge");
  });
});

describe("what a finding may cite", () => {
  test("naming the check that is missing does not make it an invention", async () => {
    const { github, run } = await setup([{ ...HOLE, symbols: ["requireOwner"] }]);
    await run();
    expect(github.inline).toHaveLength(1);
  });
});

describe("files that nobody can read", () => {
  test.each([
    ["at the start", ""],
    ["after the part that Git looks at", `${"// padding\n".repeat(900)}`],
  ])("a zero byte %s does not hide code", async (_, before) => {
    const { github, run, provider } = await setup([], {
      "src/open.ts": BASE,
      "src/hidden.ts": `${before}// \0\nexport const run = eval(process.env.CODE!);\n`,
    });
    const { report } = await run();
    expect(report).toMatchObject({ status: "partial", gate: { passed: false } });
    expect(provider.requests).toHaveLength(0);
    expect(github.comments[0]!.body).toMatch(/please look at these yourself:\*\*\n\n- `src\/hidden\.ts`/);
  });

  test("new code in a directory for generated files is pointed out", async () => {
    const { github, run } = await setup([], { "src/generated/run.ts": "export const x = eval(input);\n" });
    await run();
    expect(github.comments[0]!.body).toMatch(/please look at these yourself:\*\*\n\n- `src\/generated\/run\.ts`/);
  });

  test("lines that only look like comments are read", async () => {
    const { run, provider } = await setup(
      [],
      { "src/m.c": "void f(int *p) {\n  *p = 1000;\n}\n", "src/k.js": "class A {\n  #admin = true;\n}\n" },
      { "src/m.c": "void f(int *p) {\n  *p = 1;\n}\n", "src/k.js": "class A {\n  #admin = false;\n}\n" },
    );
    await run();
    const sent = provider.requests.map((r) => r.user).join("\n");
    expect(sent).toContain("*p = 1000;");
    expect(sent).toContain("#admin = true;");
  });

  test("a change of comments alone is not called reviewed, also not after the next push", async () => {
    const { run, push } = await setup([], { "src/open.ts": `// Opens a record\n${BASE}` });
    const { report } = await run();
    expect(report).toMatchObject({ status: "complete", coverage: { filesEligible: 0, filesReviewed: 0 } });
    expect(report.coverage!.skipped).toMatchObject([{ path: "src/open.ts" }]);
    const later = (await push({ "src/other.ts": "export const other = 1;\n" })).report;
    expect(later.coverage).toMatchObject({ filesEligible: 1, filesReviewed: 1, skipped: [{ path: "src/open.ts" }] });
  });

  test("who has to approve what is not a comment", async () => {
    const { run, provider } = await setup(
      [],
      { "src/open.ts": BASE, ".github/CODEOWNERS": "* @o/interns\n" },
      { ".github/CODEOWNERS": "* @o/security\n" },
    );
    await run();
    expect(provider.requests[0]!.user).toContain("* @o/interns");
  });
});

const BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";

describe("credentials", () => {
  test.each([
    ["a token", "src/keys.ts", `export const key = "ghp_${"aB3dE5gH7j".repeat(3)}K9mN1p";\n`],
    ["a key inside JSON", "account.json", `{\n  "key": "-----BEGIN ${"PRIVATE"} KEY-----\\n${BODY}"\n}\n`],
    ["a key file", "deploy/key.pem", `-----BEGIN RSA ${"PRIVATE"} KEY-----\n${BODY}\n`],
    [
      "a key next to a harmless one",
      "src/both.ts",
      `const maps = "AIza${"aB3dE5gH7jK9mN1pQ3sT5vW7yZ9".repeat(2).slice(0, 35)}";\nconst aws = "AKIA${"Q7RT2WXY5ZLM8N3P"}";\n`,
    ],
  ])("%s is reported without a model's word for it", async (_, path, content) => {
    const { github, run } = await setup([], { "src/open.ts": BASE, [path]: content });
    const { report } = await run();
    expect(report.findings).toMatchObject({ published: 1, bySeverity: { critical: 1 } });
    expect(report.gate!.passed).toBe(false);
    expect(github.inline[0]!.path).toBe(path);
    expect(github.inline[0]!.body).not.toMatch(/ghp_a|MIIE/);
  });

  test("a second key is reported although the first was dismissed", async () => {
    const line = (name: string, end: string) => `export const ${name} = "AKIA${"Q7RT2WXY5ZLM"}${end}";\n`;
    const { github, run, push } = await setup([], { "src/open.ts": BASE, "src/keys.ts": line("a", "8N3P") });
    await run();
    github.reply(github.inline[0]!.id, "Not a bug");
    const { report } = await push({ "src/keys.ts": line("a", "8N3P") + line("b", "4K6J") });
    expect(report.findings!.published).toBe(1);
  });

  test("code that looks for keys is not one", async () => {
    const { report } = await (
      await setup([], {
        "src/open.ts": BASE,
        "src/pem.ts": `export const isKey = (pem: string) => pem.startsWith("-----BEGIN ${"PRIVATE"} KEY-----");\n`,
      })
    ).run();
    expect(report.findings!.discovered).toBe(0);
  });

  test("a placeholder is none", async () => {
    const { report } = await (
      await setup([], { "src/open.ts": BASE, ".env.example": `TOKEN=ghp_${"x".repeat(36)}\n` })
    ).run();
    expect(report.findings).toMatchObject({ published: 0, unconfirmed: 0 });
  });
});

describe("the sticky comment", () => {
  test("names what is still open after a harmless push, with a link", async () => {
    const { github, run, push } = await setup([HOLE]);
    await run();
    const { report } = await push({ "src/other.ts": "export const other = 1;\n" });
    const { body } = github.comments[0]!;
    expect(report.findings!.published).toBe(0);
    expect(body).toContain(`For commit ${github.pr.headSha.slice(0, 7)}.`);
    expect(body).toContain("**Open findings (1)**");
    expect(body).toContain(
      `| Critical | Any user can open any record | \`src/open.ts:2\` | [Comment](https://github.com/o/r/pull/7#discussion_r${github.inline[0]!.id}) |`,
    );
    expect(body).toContain("**This check fails:** 1 critical finding is open.");
    expect(report.gate!.passed).toBe(false);
  });

  test("says that it is about an older commit while the next review runs, and after one that broke", async () => {
    const { repo, github, provider, run } = await setup([]);
    await run();
    const before = github.pr.headSha.slice(0, 7);
    github.pr.headSha = await repo.commit({ "src/open.ts": `${HEAD}export const b = 2;\n` });
    const after = github.pr.headSha.slice(0, 7);
    let during = "";
    const reply = provider.generate.bind(provider);
    provider.generate = async (...args) => {
      during = github.comments[0]!.body;
      return reply(...args);
    };
    github.createReview = github.updateReviewComment = async () => undefined;
    const broken = github.issueComments;
    let reads = 0;
    // The summary cannot be written, but the note can.
    github.issueComments = async () => {
      if (++reads === 2) throw new Error("a bug");
      return broken();
    };
    await expect(run()).rejects.toThrow("a bug");
    expect(during).toContain(`A review of ${after} has started. What follows is about ${before}.`);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]!.body).toContain(
      `The review of ${after} did not finish. What follows is about ${before}.`,
    );
    await run();
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]!.body).not.toContain("What follows is about");
  });

  test("a first review that breaks leaves a summary, and the next one uses it", async () => {
    const { github, provider, run } = await setup([HOLE]);
    const create = github.createReview.bind(github);
    github.createReview = async () => {
      throw new Error("a bug");
    };
    await expect(run()).rejects.toThrow("a bug");
    expect(github.comments[0]!.body).toContain("Review failed");
    github.createReview = create;
    provider.requests.length = 0;
    expect((await run()).report).toMatchObject({ status: "complete", findings: { published: 1 } });
    expect(github.comments).toHaveLength(1);
  });

  test("running a finished review again answers a reply", async () => {
    const { github, run } = await setup([HOLE]);
    await run();
    github.reply(github.inline[0]!.id, "Not a bug, the gateway checks this.");
    const { report } = await run();
    expect(report).toMatchObject({ status: "complete", findings: { closedByReply: 1 }, gate: { passed: true } });
    expect((await run()).report).toMatchObject({ status: "skipped", gate: { passed: true } });
  });
});

describe("resolving a thread", () => {
  test("closes a finding, and running the review again brings the summary up to date", async () => {
    const { github, run } = await setup([HOLE]);
    await run();
    github.resolved.push(`T${github.inline[0]!.id}`);
    expect((await run()).report.gate!.passed).toBe(true);
    expect(github.comments[0]!.body).not.toMatch(/This check fails|Open findings/);
    expect((await run()).report.status).toBe("skipped");
  });

  test("is not enough when the author has no access to the repository", async () => {
    const { github, run } = await setup([HOLE]);
    github.pr.authorTrusted = false;
    await run();
    github.resolved.push(`T${github.inline[0]!.id}`);
    expect((await run()).report.gate!.passed).toBe(false);
  });

  test("a comment that GitHub does not list yet still counts", async () => {
    const { github, run } = await setup([HOLE]);
    const list = github.reviewComments;
    github.reviewComments = async () => [];
    expect((await run()).report.gate!.passed).toBe(false);
    github.reviewComments = list;
    expect((await run()).report.gate!.passed).toBe(false);
    expect(github.comments[0]!.body).toContain(`#discussion_r${github.inline[0]!.id}`);
    expect(github.inline).toHaveLength(1);
  });
});

describe("later reviews", () => {
  test.each([false, true])("a serious finding is no duplicate of a milder one, closed: %p", async (closed) => {
    const minor: ScriptedFinding = {
      ...HOLE,
      title: "Unknown records give an unclear error",
      claim: "load throws without the identifier.",
      severity: "medium",
      verdict: { verified_severity: "medium", actionability: 99, technical_correctness: 99, evidence_sufficiency: 99 },
    };
    const findings = [minor];
    const s = await setup(findings, {}, { ".github/ai-review.yml": `${SETTINGS}ranking: {min-quality-score: 50}\n` });
    await s.run();
    expect(s.github.inline).toHaveLength(1);
    if (closed) s.github.resolved.push(`T${s.github.inline[0]!.id}`);
    findings.splice(0, 1, { ...HOLE, duplicateOf: "known" });
    await s.push({ "src/open.ts": HEAD.replace("user: any", "user: unknown") });
    expect(s.github.inline.filter((c) => c.replyTo === undefined)).toHaveLength(2);
  });

  test("a serious comment is not closed because its file is gone", async () => {
    const s = await setup([{ ...HOLE, recheck: { status: "present", reason: "It moved." } }]);
    await s.run();
    const { report } = await s.push({ "src/open.ts": null, "lib/unlock.ts": `// Moved\n\n${HEAD}` });
    expect(report).toMatchObject({ findings: { fixed: 0 }, gate: { passed: false } });
  });

  test("a closed comment does not swallow a different and worse finding on the same line", async () => {
    const minor: ScriptedFinding = {
      ...HOLE,
      title: "A record that does not exist gives an unclear error",
      claim: "load throws a message without the identifier.",
      category: "security",
      severity: "medium",
      verdict: { verified_severity: "medium" },
    };
    const findings = [minor];
    const s = await setup(findings);
    await s.run();
    s.github.reply(s.github.inline[0]!.id, "Won't fix");
    findings.splice(0, 1, HOLE);
    await s.push({ "src/open.ts": HEAD.replace("user: any", "user: unknown") });
    expect(s.github.inline.filter((c) => c.replyTo === undefined)).toHaveLength(2);
  });

  test("a serious comment is only closed when two models say that it is fixed", async () => {
    const s = await setup([HOLE]);
    await s.run();
    const reply = s.provider.generate.bind(s.provider);
    let asked = 0;
    s.provider.generate = async (request, signal) => {
      if (request.task !== "revalidate") return reply(request, signal);
      const answer = await reply(request, signal);
      return ++asked === 1 ? answer : { ...answer, text: answer.text.replace('"fixed"', '"unclear"') };
    };
    const { report } = await s.push({ "src/open.ts": BASE });
    expect(asked).toBe(2);
    expect(report).toMatchObject({ findings: { fixed: 0 }, gate: { passed: false } });
  });

  test("the strong model reads code that no word marks as risky, without the author's description", async () => {
    const { provider, run } = await setup(
      [],
      { "src/open.ts": BASE, "src/list.ts": "export const last = (xs: number[]) => xs[xs.length];\n" },
      { "src/list.ts": "export const last = (xs: number[]) => xs[xs.length - 1];\n" },
    );
    const { report } = await run();
    const of = (task: string) => provider.requests.find((r) => r.task === task)!.user;
    expect(of("generate")).toContain("Safe refactoring");
    expect(of("direct-review")).toContain("xs[xs.length]");
    expect(of("direct-review")).not.toContain("Safe refactoring");
    expect(report.coverage!.unitsReadTwice).toBe(1);
  });

  test("that extra reading can fail without making the review incomplete", async () => {
    const { provider, run } = await setup([], { "src/open.ts": BASE.replace("&& load", "&& await load") });
    const failing: ModelProvider = {
      name: "failing",
      countTokens: (r) => provider.countTokens(r),
      generate: (r, s) =>
        r.task === "direct-review"
          ? Promise.reject(new ProviderError("Provider error 500", "unbilled", false))
          : provider.generate(r, s),
    };
    const settings = await run({ createProvider: () => failing });
    expect(settings.report.status).toBe("complete");
    expect(settings.report.coverage!.unitsReadTwice).toBe(0);
  });
});

describe("the gate", () => {
  const { gate } = parseConfig(null);
  const open = (severity?: Severity, unconfirmed = false) => ({ severity, unconfirmed });
  test("fails for what is open and for what was not read, and says both", () => {
    expect(gateOf(gate, "complete", [])).toEqual({ passed: true, reasons: [] });
    expect(gateOf(gate, "complete", [open("high"), open("low")]).passed).toBe(true);
    expect(gateOf(gate, "partial", [open("critical"), open("critical", true)]).reasons).toEqual([
      "part of this change was not reviewed",
      "2 critical findings are open, 1 of them unconfirmed",
    ]);
    for (const status of ["skipped", "failed", "stale"] as const) expect(gateOf(gate, status, []).passed).toBe(false);
  });
  test("follows its settings", () => {
    expect(gateOf({ "fail-on": "high", "require-complete": true }, "complete", [open("high")]).passed).toBe(false);
    expect(gateOf({ "fail-on": "off", "require-complete": false }, "partial", [open("critical")]).passed).toBe(true);
    // Written by a version that did not note the severity in a form that can be read.
    expect(gateOf(gate, "complete", [open()]).passed).toBe(false);
  });

  test("a fork without the label does not pass, and a draft or a closed pull request does", async () => {
    const { github, run } = await setup([]);
    github.pr.headRepoId = 2;
    expect((await run()).report).toMatchObject({ status: "skipped", gate: { passed: false } });
    github.pr.draft = true;
    expect((await run()).report).toMatchObject({ status: "skipped", gate: { passed: true } });
    github.pr.state = "closed";
    expect((await run()).report).toMatchObject({ status: "skipped", gate: { passed: true } });
  });
});
