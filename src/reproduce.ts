import { join } from "node:path";
import * as core from "@actions/core";
import type * as z from "zod/v4";
import { GitRepo } from "./git/repo.ts";
import { GitHubClient } from "./github/client.ts";
import { confirmFindings } from "./reproduce/confirm.ts";
import { PlanSchema, ResultsSchema } from "./reproduce/contracts.ts";
import { runPlan } from "./reproduce/sandbox.ts";

/** Entry point of the two actions in reproduce/ and confirm/. */
const env = (name: string): string => process.env[name]?.trim() ?? "";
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
  const token = env("DEEP_REVIEW_GITHUB_TOKEN");
  if (token) core.setSecret(token);
  const repository = env("GITHUB_REPOSITORY");
  const plan = await readJson(env("DEEP_REVIEW_PLAN_PATH"), PlanSchema, "plan");
  if (plan.repository !== repository) throw new Error("The plan belongs to another repository");

  if (process.argv[2] === "confirm") {
    const results = await readJson(env("DEEP_REVIEW_RESULTS_PATH"), ResultsSchema, "results file");
    const github = new GitHubClient(token, repository, plan.pullRequest, env("GITHUB_API_URL") || undefined);
    const { confirmed, reason } = await confirmFindings(
      github,
      plan,
      results,
      env("DEEP_REVIEW_BOT_LOGIN") || "github-actions[bot]",
    );
    core.setOutput("confirmed", confirmed);
    core.info(confirmed > 0 ? `Reproduced ${confirmed} finding(s)` : `Nothing to confirm: ${reason}`);
    return;
  }

  const cancel = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => cancel.abort(new Error("The workflow was cancelled")));
  const repo = await GitRepo.fetchCommits(
    `${env("GITHUB_SERVER_URL") || "https://github.com"}/${repository}.git`,
    [plan.baseSha, plan.headSha],
    token || null,
    cancel.signal,
  );
  // The tests can print anything, including text that the runner would take for a command.
  const quote = crypto.randomUUID();
  try {
    const results = await runPlan(plan, repo, cancel.signal, (text) =>
      process.stdout.write(`::stop-commands::${quote}\n${text}\n::${quote}::\n`),
    );
    const path = join(env("RUNNER_TEMP") || ".", "deep-review-results.json");
    await Bun.write(path, JSON.stringify(results));
    core.setOutput("results-path", path);
  } finally {
    await repo.dispose();
  }
}

try {
  await main();
} catch (error) {
  core.setFailed(error instanceof Error ? error.message : String(error));
}
process.exit(process.exitCode ?? 0);
