import { join } from "node:path";
import * as core from "@actions/core";
import type * as z from "zod/v4";
import { GitRepo } from "./git/repo.ts";
import { GitHubClient } from "./github/client.ts";
import { confirmFindings } from "./reproduce/confirm.ts";
import { PlanSchema, ResultsSchema } from "./reproduce/contracts.ts";
import { runPlan } from "./reproduce/sandbox.ts";
import { cancellation, env, fail, input, logUntrusted, maskToken, setOutput } from "./runner.ts";

/** Entry point of the two actions in reproduce/ and confirm/. */
const MAX_BYTES = 512 * 1024;

async function readJson<T>(path: string, schema: z.ZodType<T>, what: string): Promise<T> {
  const file = Bun.file(path);
  if (!path || !(await file.exists()) || file.size > MAX_BYTES) throw new Error(`The ${what} is missing or too large`);
  try {
    return schema.parse(await file.json());
  } catch {
    throw new Error(`The ${what} is not valid`);
  }
}

async function main(): Promise<void> {
  const token = input("github-token");
  maskToken(token);
  const repository = env("GITHUB_REPOSITORY");
  const plan = await readJson(input("plan-path"), PlanSchema, "plan");
  if (plan.repository !== repository) throw new Error("The plan belongs to another repository");

  if (process.argv[2] === "confirm") {
    const results = await readJson(input("results-path"), ResultsSchema, "results file");
    const github = new GitHubClient(token, repository, plan.pullRequest, env("GITHUB_API_URL") || undefined);
    const { confirmed, reason } = await confirmFindings(
      github,
      plan,
      results,
      input("bot-login") || "github-actions[bot]",
    );
    setOutput("confirmed", confirmed);
    core.info(confirmed > 0 ? `Reproduced ${confirmed} finding(s)` : `Nothing to confirm: ${reason}`);
    return;
  }

  const signal = cancellation();
  const repo = await GitRepo.fetchCommits(
    `${env("GITHUB_SERVER_URL") || "https://github.com"}/${repository}.git`,
    [plan.baseSha, plan.headSha],
    token || null,
    signal,
  );
  try {
    const results = await runPlan(plan, repo, signal, logUntrusted);
    const path = join(env("RUNNER_TEMP") || ".", "deep-review-results.json");
    await Bun.write(path, JSON.stringify(results));
    setOutput("results-path", path);
  } finally {
    await repo.dispose();
  }
}

try {
  await main();
} catch (error) {
  fail(error);
}
process.exit(process.exitCode ?? 0);
