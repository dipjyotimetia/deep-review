import { join, resolve } from "node:path";
import * as core from "@actions/core";
import { GitHubClient } from "./github/client.ts";
import { KEYED, ProviderRouter, type Credentials } from "./models/router.ts";
import { reviewPullRequest } from "./orchestrator/review.ts";
import { readSarif } from "./report/sarif-import.ts";
import { exportOtlp, otlpTarget } from "./telemetry/otlp.ts";
import { Telemetry } from "./telemetry/telemetry.ts";

/** Composite actions do not turn inputs into INPUT_* variables, so action.yml maps them one by one. */
const env = (name: string): string => process.env[name]?.trim() ?? "";

function required(name: string, label: string): string {
  const value = env(name);
  if (!value) throw new Error(`${label} is not set`);
  return value;
}

async function triggeringEvent(): Promise<{ number: number; pushed: boolean }> {
  const event = (await Bun.file(required("GITHUB_EVENT_PATH", "GITHUB_EVENT_PATH")).json()) as {
    action?: unknown;
    pull_request?: { number?: unknown };
  };
  const number = event.pull_request?.number;
  if (typeof number !== "number")
    throw new Error("This action only runs on pull_request_target and pull_request events");
  return { number, pushed: event.action === "synchronize" };
}

async function main(): Promise<void> {
  const token = required("DEEP_REVIEW_GITHUB_TOKEN", "The github-token input");
  core.setSecret(token);
  const credentials: Credentials = { keys: {}, baseUrls: {} };
  for (const id of KEYED) {
    const prefix = `DEEP_REVIEW_${id.toUpperCase().replaceAll("-", "_")}`;
    const key = env(`${prefix}_API_KEY`);
    if (key) {
      core.setSecret(key);
      credentials.keys[id] = key;
    }
    const url = env(`${prefix}_BASE_URL`);
    if (url) credentials.baseUrls![id] = url;
  }

  const maxCost = env("DEEP_REVIEW_MAX_COST_USD");
  if (maxCost && !(Number(maxCost) > 0)) throw new Error(`max-cost-usd must be a positive number, not "${maxCost}"`);
  const repository = required("GITHUB_REPOSITORY", "GITHUB_REPOSITORY");
  const { number, pushed } = await triggeringEvent();
  const cancel = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => cancel.abort(new Error("The workflow was cancelled")));

  const webUrl = `${env("GITHUB_SERVER_URL") || "https://github.com"}/${repository}`;
  const dryRun = env("DEEP_REVIEW_DRY_RUN") === "true";
  const { report, summary, sarif, plan, walkthrough } = await reviewPullRequest({
    github: new GitHubClient(token, repository, number, env("GITHUB_API_URL") || undefined),
    repository,
    gitRemote: `${webUrl}.git`,
    webUrl,
    gitToken: token,
    configPath: env("DEEP_REVIEW_CONFIG_PATH") || ".github/ai-review.yml",
    overrides: {
      withKey: KEYED.filter((id) => credentials.keys[id]),
      ...(env("DEEP_REVIEW_PROFILE") ? { profile: env("DEEP_REVIEW_PROFILE") } : {}),
      ...(env("DEEP_REVIEW_PROVIDER") ? { provider: env("DEEP_REVIEW_PROVIDER") } : {}),
      ...(maxCost ? { maxCostUsd: Number(maxCost) } : {}),
    },
    bot: env("DEEP_REVIEW_BOT_LOGIN") || "github-actions[bot]",
    pushed,
    dryRun,
    force: env("DEEP_REVIEW_FORCE") === "true",
    linters: await readSarif(
      env("DEEP_REVIEW_SARIF_FILES")
        .split("\n")
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => resolve(env("GITHUB_WORKSPACE") || ".", p)),
    ),
    telemetry: new Telemetry(),
    signal: cancel.signal,
    createProvider: (config) => new ProviderRouter(config, credentials),
  });

  const reportPath = join(env("RUNNER_TEMP") || ".", "deep-review-report.json");
  await Bun.write(reportPath, JSON.stringify(report, null, 2));
  core.setOutput("status", report.status);
  core.setOutput("findings", report.findings?.published ?? 0);
  core.setOutput("cost-usd", (report.costMicros / 1_000_000).toFixed(6));
  core.setOutput("report-path", reportPath);
  const sarifPath = sarif ? join(env("RUNNER_TEMP") || ".", "deep-review.sarif") : "";
  if (sarif) await Bun.write(sarifPath, JSON.stringify(sarif, null, 2));
  core.setOutput("sarif-path", sarifPath);
  const planPath = plan ? join(env("RUNNER_TEMP") || ".", "deep-review-plan.json") : "";
  if (plan) await Bun.write(planPath, JSON.stringify(plan));
  core.setOutput("reproduction-plan-path", planPath);
  if (env("GITHUB_STEP_SUMMARY")) {
    core.summary.addRaw(summary.replace(/<!--[\s\S]*?-->\s*$/, ""), true);
    // Otherwise it is in the Artifacts tab.
    if (dryRun && walkthrough) core.summary.addRaw(`\n${walkthrough}`, true);
    await core.summary.write();
  }

  const collector = otlpTarget(process.env);
  const problem = collector && (await exportOtlp(report, collector));
  if (problem) core.warning(`Telemetry was not exported: ${problem}`);

  if (report.status === "skipped") core.notice(`Review skipped: ${report.statusReasons.join("; ")}`);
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
