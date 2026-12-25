import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config/load.ts";
import { ScriptedProvider } from "../src/evals/scripted.ts";
import { GitRepo } from "../src/git/repo.ts";
import { reviewPullRequest } from "../src/orchestrator/review.ts";
import { confirmFindings } from "../src/reproduce/confirm.ts";
import { planDigest, PlanSchema, ResultsSchema, type Plan, type Results } from "../src/reproduce/contracts.ts";
import { runPlan } from "../src/reproduce/sandbox.ts";
import { Telemetry } from "../src/telemetry/telemetry.ts";
import { FakeGitHub, TestRepo } from "./helpers.ts";

const IMAGE = "oven/bun@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b";
const BASE = "export function total(price: number, discount: number): number {\n  return price - discount;\n}\n";
const TEST = `import { expect, test } from "bun:test";\nimport { total } from "../src/total";\ntest("discount", () => expect(total(10, 3)).toBe(7));\n`;
const CONFIG = `reproduction:\n  enabled: true\n  image: ${IMAGE}\n  command: [bun, test, "./{test}"]\n  test-path: tests/deep-review-{id}.test.ts\n`;
const signal = new AbortController().signal;

const cleanup: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const f of cleanup) await f();
});

async function reviewed() {
  const repo = await TestRepo.create({ "src/total.ts": BASE, "tests/.keep": "", ".github/ai-review.yml": CONFIG });
  cleanup.push(repo.dispose);
  const baseSha = await repo.git("rev-parse", "HEAD");
  const headSha = await repo.commit({ "src/total.ts": BASE.replace("price - discount", "price") });
  const github = new FakeGitHub(
    {
      number: 7,
      title: "",
      body: "",
      author: "dana",
      authorTrusted: true,
      state: "open",
      draft: false,
      baseRef: "main",
      baseSha,
      headSha,
      baseRepoId: 1,
      headRepoId: 1,
      labels: [],
      isPublic: false,
    },
    async () => baseSha,
  );
  const provider = new ScriptedProvider(
    [
      {
        title: "Total ignores the discount",
        claim: "total returns the price.",
        category: "correctness",
        severity: "high",
        anchor: { path: "src/total.ts", quote: "return price;" },
        verdict: { verified_severity: "high" },
      },
    ],
    TEST,
  );
  const outcome = await reviewPullRequest({
    github,
    repository: "o/r",
    gitRemote: `file://${repo.path}`,
    webUrl: "https://github.com/o/r",
    gitToken: null,
    configPath: ".github/ai-review.yml",
    overrides: {},
    bot: "github-actions[bot]",
    dryRun: false,
    force: false,
    telemetry: new Telemetry("error"),
    signal,
    createProvider: () => provider,
  });
  return { repo, github, plan: outcome.plan! };
}
const results = (plan: Plan, over: Partial<Results["results"][number]> = {}): Results => ({
  version: 1,
  plan: planDigest(plan),
  results: [
    { fingerprint: plan.tests[0]!.fingerprint, base: ["passed", "passed"], head: ["failed", "failed"], ...over },
  ],
});

describe("the plan and the confirmation", () => {
  test("the plan is bound to both commits, and what runs comes from the base branch", async () => {
    const { github, plan } = await reviewed();
    expect(PlanSchema.parse(plan)).toMatchObject({
      repository: "o/r",
      pullRequest: 7,
      baseSha: github.pr.baseSha,
      headSha: github.pr.headSha,
      image: IMAGE,
      command: ["bun", "test", "./{test}"],
      tests: [{ content: TEST }],
    });
    expect(plan.tests[0]!.path).toBe(`tests/deep-review-${plan.tests[0]!.fingerprint.slice(0, 8)}.test.ts`);
  });

  test("a reproduction is noted once in the comment", async () => {
    const { github, plan } = await reviewed();
    expect(await confirmFindings(github, plan, results(plan), "github-actions[bot]")).toMatchObject({ confirmed: 1 });
    expect(github.inline[0]!.body).toContain("**Reproduced.**");
    expect(github.inline[0]!.body).toContain("Total ignores the discount");
    const before = github.inline[0]!.body;
    expect(await confirmFindings(github, plan, results(plan), "github-actions[bot]")).toMatchObject({ confirmed: 0 });
    expect(github.inline[0]!.body).toBe(before);
  });

  test("anything less, or results that belong elsewhere, change nothing", async () => {
    const { github, plan } = await reviewed();
    const before = github.inline[0]!.body;
    const good = results(plan);
    const attempts: Results[] = [
      results(plan, { base: ["failed"], head: [] }),
      results(plan, { head: ["failed", "passed"] }),
      results(plan, { head: ["error", "error"] }),
      results(plan, { fingerprint: "a".repeat(32) }),
      { ...good, plan: "b".repeat(64) },
      { ...good, results: [...good.results, ...good.results] },
    ];
    for (const r of attempts)
      expect(await confirmFindings(github, plan, r, "github-actions[bot]")).toMatchObject({ confirmed: 0 });
    github.pr.headSha = "c".repeat(40);
    expect(await confirmFindings(github, plan, good, "github-actions[bot]")).toMatchObject({ confirmed: 0 });
    expect(github.inline[0]!.body).toBe(before);
  });

  test("the configuration has to pin the image and keep the test inside the repository", () => {
    expect(() => parseConfig(CONFIG.replace(/@sha256:\w+/, ":latest"))).toThrow("pinned");
    expect(() => parseConfig(CONFIG.replace("tests/deep", "../deep"))).toThrow("relative path");
    expect(() => parseConfig(CONFIG.replace("./{test}", "all"))).toThrow("{test}");
    expect(() => parseConfig("reproduction: { enabled: true }")).toThrow("image");
    expect(parseConfig(null).reproduction.enabled).toBe(false);
  });
});

const hasDocker = Bun.which("docker") !== null && Bun.spawnSync(["docker", "info"]).exitCode === 0;
describe.skipIf(!hasDocker)("the sandbox, with real Docker", () => {
  const run = async (repo: TestRepo, plan: Plan) => {
    const git = await GitRepo.fetchCommits(`file://${repo.path}`, [plan.baseSha, plan.headSha], null, signal);
    let log = "";
    try {
      return { log: () => log, results: (await runPlan(plan, git, signal, (t) => void (log += t))).results };
    } finally {
      await git.dispose();
    }
  };

  test("a test that shows the defect passes on the base and fails on the head", async () => {
    const { repo, plan } = await reviewed();
    const { results, log } = await run(repo, plan);
    expect(results, log()).toEqual([
      { fingerprint: plan.tests[0]!.fingerprint, base: ["passed", "passed"], head: ["failed", "failed"] },
    ]);
  }, 120_000);

  test("the bundled entry point runs a plan, and hides what the test prints from the runner", async () => {
    const { repo, plan } = await reviewed();
    const dir = await mkdtemp(join(tmpdir(), "deep-review-entry-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    await Bun.$`mkdir -p ${dir}/o && ln -s ${repo.path} ${dir}/o/r.git`.quiet();
    await Bun.$`${process.execPath} scripts/build.ts ${dir}/dist`.cwd(join(import.meta.dir, "..")).quiet();
    const noisy = `console.log("::set-output name=x::y");\n${TEST}`;
    const changed = { ...plan, tests: [{ ...plan.tests[0]!, content: noisy }] };
    await Bun.write(join(dir, "plan.json"), JSON.stringify(changed));
    await Bun.write(join(dir, "output"), "");
    const env = {
      PATH: process.env["PATH"]!,
      HOME: dir,
      DOCKER_HOST: process.env["DOCKER_HOST"] ?? "",
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: join(dir, "output"),
      GITHUB_REPOSITORY: "o/r",
      GITHUB_SERVER_URL: `file://${dir}`,
      DEEP_REVIEW_PLAN_PATH: join(dir, "plan.json"),
    };
    const proc = Bun.spawn([process.execPath, "dist/reproduce.js", "run"], { cwd: dir, env, stdout: "pipe" });
    const log = await new Response(proc.stdout).text();
    expect(await proc.exited, log).toBe(0);
    expect(await Bun.file(join(dir, "output")).text()).toContain("results-path");
    const written = ResultsSchema.parse(await Bun.file(join(dir, "deep-review-results.json")).json());
    expect(written).toMatchObject({
      plan: planDigest(changed),
      results: [{ base: ["passed", "passed"], head: ["failed", "failed"] }],
    });
    expect(log.indexOf("::stop-commands::")).toBeLessThan(log.indexOf("::set-output"));
    expect(log.indexOf("::stop-commands::")).toBeGreaterThanOrEqual(0);
  }, 120_000);

  test("code in the sandbox finds no network, credentials, privileges or writable files", async () => {
    const { repo, plan } = await reviewed();
    const probe = `import { expect, test } from "bun:test";
import { writeFileSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
test("probe", async () => {
  expect(process.getuid!()).toBe(65534);
  for (const path of ["/work/x", "/x", "/work/src/total.ts"]) expect(() => writeFileSync(path, "x")).toThrow();
  writeFileSync("/tmp/x", "x");
  expect(Object.keys(networkInterfaces()).filter((n) => n !== "lo")).toEqual([]);
  expect(await fetch("https://1.1.1.1").then(() => "reached", () => "blocked")).toBe("blocked");
  const status = readFileSync("/proc/self/status", "utf8");
  expect(status).toMatch(/CapEff:\\s+0000000000000000/);
  expect(status).toMatch(/NoNewPrivs:\\s+1/);
  expect(JSON.stringify(process.env)).not.toMatch(/TOKEN|KEY|SECRET/);
});
`;
    process.env["PROBE_TOKEN"] = "x";
    const { results, log } = await run(repo, { ...plan, tests: [{ ...plan.tests[0]!, content: probe }] });
    delete process.env["PROBE_TOKEN"];
    expect(results[0]!.base, log()).toEqual(["passed"]);
  }, 120_000);

  test("a test that hangs or cannot start is an error, not a failure", async () => {
    const { repo, plan } = await reviewed();
    const hang = { ...plan, timeoutSeconds: 5, command: ["sh", "-c", "sleep 60", "{test}"] };
    expect((await run(repo, hang)).results[0]).toMatchObject({ base: ["error"], head: [] });
    expect((await run(repo, { ...plan, command: ["no-such-command", "{test}"] })).results[0]).toMatchObject({
      base: ["error"],
      head: [],
    });
    expect(Bun.spawnSync(["docker", "ps", "-q"]).stdout.toString()).toBe("");
  }, 120_000);

  test("a link in the pull request cannot make the test file land somewhere else", async () => {
    const { repo, plan } = await reviewed();
    const outside = await TestRepo.create({ x: "" });
    cleanup.push(outside.dispose);
    await Bun.$`rm -r tests && ln -s ${outside.path} tests`.cwd(repo.path).quiet();
    const headSha = await repo.commit({});
    const { results } = await run(repo, { ...plan, headSha });
    expect(results[0]).toMatchObject({ base: ["passed"], head: ["error"] });
    expect(await outside.git("status", "--porcelain")).toBe("");
  }, 120_000);
});
