import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedProvider } from "../src/evals/scripted.ts";
import type { ModelRequest } from "../src/models/provider.ts";
import { TestRepo } from "./helpers.ts";

/**
 * Runs the bundled action as GitHub would, with the real SDK and the real Octokit,
 * against local HTTP servers that stand in for the two APIs.
 */
const out = await mkdtemp(join(tmpdir(), "deep-review-e2e-"));
afterAll(() => rm(out, { recursive: true, force: true }));

test("the bundled action reviews a pull request end to end", async () => {
  const build = Bun.spawn(["bun", "scripts/build.ts", join(out, "dist")], {
    cwd: join(import.meta.dir, ".."),
    stdout: "ignore",
  });
  expect(await build.exited).toBe(0);

  const root = await TestRepo.create({
    "src/total.ts": "export function total(price: number, discount: number) {\n  return price - discount;\n}\n",
  });
  const base = await root.git("rev-parse", "HEAD");
  const head = await root.commit({
    "src/total.ts": "export function total(price: number, discount: number) {\n  return price;\n}\n",
  });
  await Bun.$`mkdir -p ${out}/server/o && ln -s ${root.path} ${out}/server/o/r.git`.quiet();

  const posted: { method: string; path: string; body: any }[] = [];
  const github = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.headers.get("authorization") !== "token gh-token") return new Response("{}", { status: 401 });
      if (req.method !== "GET") {
        posted.push({ method: req.method, path: pathname, body: await req.json() });
        return Response.json({ id: posted.length });
      }
      if (pathname === "/repos/o/r/pulls/7") {
        const repo = { id: 1 };
        return Response.json({
          number: 7,
          title: "Simplify",
          body: null,
          state: "open",
          draft: false,
          labels: [],
          base: { ref: "main", sha: base, repo },
          head: { sha: head, repo },
        });
      }
      if (pathname.startsWith("/repos/o/r/compare/")) return Response.json({ merge_base_commit: { sha: base } });
      return Response.json([]);
    },
  });

  const scripted = new ScriptedProvider([
    {
      title: "Total ignores the discount",
      claim: "total no longer subtracts the discount.",
      category: "correctness",
      severity: "high",
      anchor: { path: "src/total.ts", quote: "return price;" },
      symbols: ["total"],
      verdict: { verified_severity: "high" },
    },
  ]);
  const bodies: any[] = [];
  let limitedOnce = false;
  const anthropic = Bun.serve({
    port: 0,
    async fetch(req) {
      const body: any = await req.json();
      if (new URL(req.url).pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 2000 });
      if (!limitedOnce) {
        limitedOnce = true;
        return Response.json(
          { type: "error", error: { type: "rate_limit_error", message: "slow down" } },
          { status: 429, headers: { "retry-after": "1" } },
        );
      }
      bodies.push(body);
      const fields = Object.keys(body.output_config.format.schema.properties);
      const task = fields.includes("findings")
        ? "generate"
        : fields.includes("challenges")
          ? "counterexample"
          : "judge";
      const reply = await scripted.generate(
        { task, model: body.model, system: "", user: body.messages[0].content } as ModelRequest<unknown>,
        req.signal,
      );
      return Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: body.model,
        stop_reason: "end_turn",
        stop_sequence: null,
        content: [
          { type: "thinking", thinking: "", signature: "x" },
          { type: "text", text: reply.text, citations: null },
        ],
        usage: { input_tokens: 2000, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      });
    },
  });

  await Bun.write(`${out}/event.json`, JSON.stringify({ pull_request: { number: 7 } }));
  await Bun.write(`${out}/output`, "");
  await Bun.write(`${out}/summary`, "");
  const run = Bun.spawn(["bun", "--no-env-file", "--no-install", "dist/action.js"], {
    cwd: out,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"]!,
      HOME: out,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_EVENT_PATH: `${out}/event.json`,
      GITHUB_API_URL: `http://localhost:${github.port}`,
      GITHUB_SERVER_URL: `file://${out}/server`,
      GITHUB_OUTPUT: `${out}/output`,
      GITHUB_STEP_SUMMARY: `${out}/summary`,
      RUNNER_TEMP: out,
      DEEP_REVIEW_GITHUB_TOKEN: "gh-token",
      DEEP_REVIEW_ANTHROPIC_API_KEY: "sk-test",
      DEEP_REVIEW_ANTHROPIC_BASE_URL: `http://localhost:${anthropic.port}`,
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  await Promise.all([github.stop(true), anthropic.stop(true)]);
  await root.dispose();

  expect({ code, stderr }).toMatchObject({ code: 0 });
  expect(posted.map((p) => p.path)).toEqual(["/repos/o/r/pulls/7/reviews", "/repos/o/r/issues/7/comments"]);
  expect(posted[0]!.body).toMatchObject({
    commit_id: head,
    event: "COMMENT",
    comments: [{ path: "src/total.ts", line: 2, side: "RIGHT" }],
  });
  expect(await Bun.file(`${out}/output`).text()).toMatch(/status<<[\s\S]*complete[\s\S]*findings<<[\s\S]*1/);
  expect(await Bun.file(`${out}/summary`).text()).toContain("Review complete");

  // Rejected by the current models, so they must never be sent.
  for (const b of bodies) {
    for (const key of ["temperature", "top_p", "top_k", "tools", "tool_choice"]) expect(b).not.toHaveProperty(key);
    expect(b.thinking).toEqual({ type: "adaptive" });
    expect(b.messages).toHaveLength(1);
  }
  const report = await Bun.file(`${out}/deep-review-report.json`).json();
  expect(report.budget.reservationOverruns).toBe(0);
  expect(report.metrics.review_llm_errors_total).toBe(1);
  // The key is only allowed to appear where the runner masks it.
  expect((stdout + stderr).replace(/::add-mask::.*/g, "")).not.toContain("sk-test");
  expect(JSON.stringify(report)).not.toContain("gh-token");
}, 60_000);
