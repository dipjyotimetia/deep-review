import { join } from "node:path";
import * as core from "@actions/core";
import { GitHubClient } from "./github/client.ts";
import { AnthropicProvider } from "./models/anthropic.ts";
import { reviewPullRequest } from "./orchestrator/review.ts";
import { Telemetry } from "./telemetry/telemetry.ts";

/** Composite actions do not turn inputs into INPUT_* variables, so action.yml maps them one by one. */
const env = (name: string): string => process.env[name]?.trim() ?? "";

function required(name: string, label: string): string {
  const value = env(name);
  if (!value) throw new Error(`${label} is not set`);
  return value;
}

async function pullRequestNumber(): Promise<number> {
  const event = (await Bun.file(required("GITHUB_EVENT_PATH", "GITHUB_EVENT_PATH")).json()) as { pull_request?: { number?: unknown } };
  const number = event.pull_request?.number;
  if (typeof number !== "number") throw new Error("This action only runs on pull_request_target and pull_request events");
  return number;
}

async function main(): Promise<void> {
  const token = required("DEEP_REVIEW_GITHUB_TOKEN", "The github-token input");
  const apiKey = env("DEEP_REVIEW_ANTHROPIC_API_KEY");
  core.setSecret(token);
  if (apiKey) core.setSecret(apiKey);
  else {
    // Workflows started by Dependabot do not get repository secrets.
    core.warning("Review skipped: the anthropic-api-key input is empty");
    core.setOutput("status", "skipped");
    return;
  }

  const maxCost = env("DEEP_REVIEW_MAX_COST_USD");
  if (maxCost && !(Number(maxCost) > 0)) throw new Error(`max-cost-usd must be a positive number, not "${maxCost}"`);
  const repository = required("GITHUB_REPOSITORY", "GITHUB_REPOSITORY");
  const number = await pullRequestNumber();
  const cancel = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => cancel.abort(new Error("The workflow was cancelled")));

  const { report, summary } = await reviewPullRequest({
    github: new GitHubClient(token, repository, number, env("GITHUB_API_URL") || undefined),
    repository,
    gitRemote: `${env("GITHUB_SERVER_URL") || "https://github.com"}/${repository}.git`,
    gitToken: token,
    configPath: env("DEEP_REVIEW_CONFIG_PATH") || ".github/ai-review.yml",
    overrides: {
      ...(env("DEEP_REVIEW_PROFILE") ? { profile: env("DEEP_REVIEW_PROFILE") } : {}),
      ...(maxCost ? { maxCostUsd: Number(maxCost) } : {}),
    },
    bot: env("DEEP_REVIEW_BOT_LOGIN") || "github-actions[bot]",
    dryRun: env("DEEP_REVIEW_DRY_RUN") === "true",
    force: env("DEEP_REVIEW_FORCE") === "true",
    telemetry: new Telemetry(),
    signal: cancel.signal,
    createProvider: () => new AnthropicProvider(apiKey, env("DEEP_REVIEW_ANTHROPIC_BASE_URL") || undefined),
  });

  const reportPath = join(env("RUNNER_TEMP") || ".", "deep-review-report.json");
  await Bun.write(reportPath, JSON.stringify(report, null, 2));
  core.setOutput("status", report.status);
  core.setOutput("findings", report.findings?.published ?? 0);
  core.setOutput("cost-usd", (report.costMicros / 1_000_000).toFixed(6));
  core.setOutput("report-path", reportPath);
  if (env("GITHUB_STEP_SUMMARY")) await core.summary.addRaw(summary.replace(/<!--[\s\S]*?-->\s*$/, ""), true).write();

  if (report.status === "failed") core.setFailed(`Review failed: ${report.statusReasons.join("; ")}`);
  else if (report.status === "partial") core.warning(`Review incomplete: ${report.statusReasons.join("; ")}`);
}

try {
  await main();
} catch (error) {
  core.setOutput("status", "failed");
  core.setFailed(error instanceof Error ? error.message : String(error));
}
// Timers and sockets of aborted requests must not keep a billed runner alive.
process.exit(process.exitCode ?? 0);
