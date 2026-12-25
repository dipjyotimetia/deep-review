import { join, resolve } from "node:path";
import * as core from "@actions/core";
import * as z from "zod/v4";
import { GitHubClient } from "./github/client.ts";
import { SIGN_IN_SECRETS } from "./models/cli.ts";
import { KEYED, ProviderRouter, type Credentials } from "./models/router.ts";
import { reviewPullRequest } from "./orchestrator/review.ts";
import { readSarif } from "./report/sarif-import.ts";
import {
  cancellation,
  env,
  fail,
  flag,
  input,
  inputVariable,
  logLine,
  maskHeaders,
  maskToken,
  notice,
  required,
  setOutput,
} from "./runner.ts";
import { exportOtlp, otlpTarget } from "./telemetry/otlp.ts";
import { Telemetry } from "./telemetry/telemetry.ts";

/** The part of the webhook event that is used. */
const EventSchema = z.object({
  action: z.string().optional(),
  pull_request: z.object({ number: z.int().positive() }),
});

async function triggeringEvent(): Promise<{ number: number; pushed: boolean }> {
  const event = EventSchema.safeParse(await Bun.file(required(env("GITHUB_EVENT_PATH"), "GITHUB_EVENT_PATH")).json());
  if (!event.success) throw new Error("This action only runs on pull_request_target and pull_request events");
  return { number: event.data.pull_request.number, pushed: event.data.action === "synchronize" };
}

async function main(): Promise<void> {
  const token = required(input("github-token"), "The github-token input");
  maskToken(token);
  // Sign-ins of the subscription tools, and what the collector's headers hold once they are decoded.
  for (const name of SIGN_IN_SECRETS) if (env(name)) core.setSecret(env(name));
  const collector = otlpTarget(process.env);
  if (collector) maskHeaders(collector.headers);

  const credentials: Credentials = { keys: {}, baseUrls: {} };
  for (const id of KEYED) {
    const key = input(`${id}-api-key`);
    if (key) {
      core.setSecret(key);
      credentials.keys[id] = key;
    }
    const url = env(inputVariable(`${id}-base-url`));
    if (url) credentials.baseUrls![id] = url;
  }

  const maxCost = input("max-cost-usd");
  if (maxCost && !(Number(maxCost) > 0)) throw new Error(`max-cost-usd must be a positive number, not "${maxCost}"`);
  const repository = required(env("GITHUB_REPOSITORY"), "GITHUB_REPOSITORY");
  const { number, pushed } = await triggeringEvent();

  const webUrl = `${env("GITHUB_SERVER_URL") || "https://github.com"}/${repository}`;
  const dryRun = flag("dry-run");
  const { report, summary, sarif, plan, walkthrough } = await reviewPullRequest({
    github: new GitHubClient(token, repository, number, env("GITHUB_API_URL") || undefined),
    repository,
    gitRemote: `${webUrl}.git`,
    webUrl,
    gitToken: token,
    configPath: input("config-path") || ".github/ai-review.yml",
    overrides: {
      withKey: KEYED.filter((id) => credentials.keys[id]),
      ...(input("profile") ? { profile: input("profile") } : {}),
      ...(input("provider") ? { provider: input("provider") } : {}),
      ...(maxCost ? { maxCostUsd: Number(maxCost) } : {}),
    },
    bot: input("bot-login") || "github-actions[bot]",
    pushed,
    dryRun,
    force: flag("force"),
    linters: await readSarif(
      input("sarif-files")
        .split("\n")
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => resolve(env("GITHUB_WORKSPACE") || ".", p)),
    ),
    telemetry: new Telemetry(core.isDebug() ? "debug" : null, logLine),
    signal: cancellation(),
    createProvider: (config) => new ProviderRouter(config, credentials),
  });

  const reportPath = join(env("RUNNER_TEMP") || ".", "deep-review-report.json");
  await Bun.write(reportPath, JSON.stringify(report, null, 2));
  setOutput("status", report.status);
  setOutput("findings", report.findings?.published ?? 0);
  setOutput("gate", report.status !== "failed" && report.gate?.passed !== false ? "passed" : "failed");
  setOutput("cost-usd", (report.costMicros / 1_000_000).toFixed(6));
  setOutput("report-path", reportPath);
  const sarifPath = sarif ? join(env("RUNNER_TEMP") || ".", "deep-review.sarif") : "";
  if (sarif) await Bun.write(sarifPath, JSON.stringify(sarif, null, 2));
  setOutput("sarif-path", sarifPath);
  const planPath = plan ? join(env("RUNNER_TEMP") || ".", "deep-review-plan.json") : "";
  if (plan) await Bun.write(planPath, JSON.stringify(plan));
  setOutput("reproduction-plan-path", planPath);
  if (env("GITHUB_STEP_SUMMARY")) {
    core.summary.addRaw(summary.replace(/<!--[\s\S]*?-->\s*$/, ""), true);
    // Otherwise it is in the Artifacts tab.
    if (dryRun && walkthrough) core.summary.addRaw(`\n${walkthrough}`, true);
    await core.summary.write();
  }

  const problem = collector && (await exportOtlp(report, collector));
  if (problem) logLine(`Telemetry was not exported: ${problem}`, "warn");

  const reasons = report.statusReasons.join("; ");
  if (report.status === "skipped") notice(`Review skipped: ${reasons}`);
  if (report.status === "failed") fail(`Review failed: ${reasons}`);
  else if (report.status === "partial") logLine(`Review incomplete: ${reasons}`, "warn");
  if (report.status !== "failed" && report.gate?.passed === false)
    fail(`Deep Review does not let this pass: ${report.gate.reasons.join("; ")}`);
}

try {
  await main();
} catch (error) {
  setOutput("status", "failed");
  setOutput("gate", "failed");
  fail(error);
}
// Timers and sockets of aborted requests must not keep a billed runner alive.
process.exit(process.exitCode ?? 0);
