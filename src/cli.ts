#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { configDigest, parseConfig } from "./config/load.ts";
import type { Config } from "./config/schema.ts";
import type { ReviewSnapshot } from "./contracts.ts";
import {
  EXPERIMENTS,
  loadCases,
  runCase,
  stability,
  summarise,
  sweep,
  type CaseResult,
  type Experiment,
} from "./evals/harness.ts";
import { FORMATS, importBenchmark, type Format, type Lookup } from "./evals/importers.ts";
import { modelMatcher, type Matcher } from "./evals/matcher.ts";
import { bySize, codeCommits, replay, StandInProvider, type Replayed } from "./evals/replay.ts";
import { ScriptedProvider } from "./evals/scripted.ts";
import { GitRepo } from "./git/repo.ts";
import { GitHubClient } from "./github/client.ts";
import { PROVIDERS } from "./models/catalog.ts";
import { KEYED, ProviderRouter, providersOf, type Credentials } from "./models/router.ts";
import { runPipeline, verifiedOf } from "./orchestrator/pipeline.ts";
import { loadRules, reviewPullRequest } from "./orchestrator/review.ts";
import { toSarif } from "./report/sarif.ts";
import { exportOtlp, otlpTarget } from "./telemetry/otlp.ts";
import { buildReport, type ReviewReport } from "./telemetry/report.ts";
import { Telemetry } from "./telemetry/telemetry.ts";
import { ENGINE_VERSION, POLICY_VERSION } from "./version.ts";

const USAGE = `deep-review ${ENGINE_VERSION}

  reviewer review --local [--base main] [--head HEAD]      review local commits and print the result
  reviewer review --repo owner/repo --pr 142 [--dry-run]   review a pull request
  reviewer explain --finding F-001 [--report FILE]         show why a finding was published or dropped
  reviewer evaluate [--dataset DIR] [--experiment NAME|all] [--provider NAME] [--runs N] [--min-surfaced 95]
  reviewer replay --repo DIR [--limit 30]                 real commits, stand-in replies: is the budget large enough?
  reviewer import --format reviewbench|martian|swe-prbench --input DIR --output DIR [--limit N]
  reviewer config validate [FILE]

Options for review: --profile economy|balanced|deep, --max-cost-usd N, --config FILE, --report FILE, --sarif FILE, --force, --verbose
Providers: ${PROVIDERS.join(", ")}. "scripted" replays prepared replies (evaluate only)
Environment: ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, OPENAI_COMPATIBLE_API_KEY, GITHUB_TOKEN (for --pr),
  OTEL_EXPORTER_OTLP_ENDPOINT. claude-code, codex and copilot use the sign-in of their own command
  With evaluate, --match-provider NAME picks who compares comments with defects that have no line
Experiments: ${Object.keys(EXPERIMENTS).join(", ")}
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    local: { type: "boolean", default: false },
    base: { type: "string", default: "main" },
    head: { type: "string", default: "HEAD" },
    repo: { type: "string" },
    pr: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    profile: { type: "string" },
    "max-cost-usd": { type: "string" },
    config: { type: "string" },
    report: { type: "string", default: "deep-review-report.json" },
    finding: { type: "string" },
    dataset: { type: "string", default: "evals/cases" },
    experiment: { type: "string", default: "full" },
    provider: { type: "string" },
    sarif: { type: "string" },
    "match-provider": { type: "string" },
    format: { type: "string" },
    input: { type: "string" },
    output: { type: "string" },
    limit: { type: "string" },
    runs: { type: "string", default: "1" },
    "min-surfaced": { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

class UsageError extends Error {}

function credentials(): Credentials {
  const keys: Credentials["keys"] = {};
  for (const id of KEYED) {
    const key = process.env[`${id.toUpperCase().replaceAll("-", "_")}_API_KEY`];
    if (key) keys[id] = key;
  }
  return { keys };
}

const createProvider = (config: Config): ProviderRouter => new ProviderRouter(config, credentials());

function overrides() {
  const cost = values["max-cost-usd"];
  if (cost !== undefined && !(Number(cost) > 0)) throw new UsageError("--max-cost-usd must be a positive number");
  return {
    withKey: KEYED.filter((id) => credentials().keys[id]),
    ...(values.provider ? { provider: values.provider } : {}),
    ...(values.profile ? { profile: values.profile } : {}),
    ...(cost ? { maxCostUsd: Number(cost) } : {}),
  };
}

function interrupt(): AbortSignal {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort(new Error("Interrupted")));
  return controller.signal;
}

async function saveReport(report: ReviewReport, sarif: object | null): Promise<void> {
  await Bun.write(values.report, JSON.stringify(report, null, 2));
  console.log(`\nReport: ${values.report}`);
  if (values.sarif && sarif) await Bun.write(values.sarif, JSON.stringify(sarif, null, 2));
  const collector = otlpTarget(process.env);
  const problem = collector && (await exportOtlp(report, collector));
  if (problem) console.error(`Telemetry was not exported: ${problem}`);
}

function printFindings(report: ReviewReport): void {
  console.log(`Status: ${report.status}${report.statusReasons.length ? ` (${report.statusReasons.join("; ")})` : ""}`);
  for (const r of report.records.filter((x) => x.outcome === "published" || x.outcome === "asked")) {
    console.log(
      `\n[${r.severity}${r.outcome === "asked" ? ", unconfirmed" : ""}] ${r.title}\n  ${r.path}:${r.line}  ${r.category}, quality ${r.quality}\n  ${r.reason}`,
    );
  }
  const f = report.findings;
  if (f) {
    console.log(
      `\n${f.discovered} candidates, ${f.rejected} rejected, ${f.abstained} undecided, ${f.duplicates} duplicates, ${f.published} published, ${f.unconfirmed} unconfirmed`,
    );
  }
  if (report.gate && !report.gate.passed) console.log(`The gate fails: ${report.gate.reasons.join("; ")}`);
  const plan =
    report.subscriptionMicros > 0
      ? ` (and plan usage worth $${(report.subscriptionMicros / 1_000_000).toFixed(4)} at API prices)`
      : "";
  console.log(
    `Cost: $${(report.costMicros / 1_000_000).toFixed(4)}${plan}, time: ${(report.durationMs / 1000).toFixed(1)}s`,
  );
}

async function reviewLocal(): Promise<number> {
  const telemetry = new Telemetry(values.verbose ? "debug" : "warn");
  const cancelled = interrupt();
  const repo = await GitRepo.local(process.cwd(), cancelled);
  const [baseSha, headSha] = await Promise.all([repo.resolve(values.base), repo.resolve(values.head)]);
  const yaml = values.config ? await Bun.file(values.config).text() : await repo.read(baseSha, ".github/ai-review.yml");
  const parsed = parseConfig(yaml, overrides());
  // There is no pull request to attach a walkthrough to.
  const config: Config = { ...parsed, publication: { ...parsed.publication, walkthrough: "off" } };
  const rulesText = await loadRules(repo, baseSha, config.rules);
  const snapshot: ReviewSnapshot = {
    repositoryId: 0,
    repository: "local",
    pullRequest: 0,
    baseSha,
    headSha,
    mergeBaseSha: await repo.mergeBase(baseSha, headSha),
    configDigest: configDigest(config, rulesText),
    policyVersion: POLICY_VERSION,
  };
  const result = await runPipeline({
    snapshot,
    repo,
    config,
    rulesText,
    provider: createProvider(config),
    telemetry,
    signal: AbortSignal.any([cancelled, AbortSignal.timeout(config.budget["timeout-seconds"] * 1000)]),
    pullRequest: { title: "", body: "" },
  });
  const report = buildReport(result.status, result.statusReasons, telemetry, snapshot, result);
  printFindings(report);
  await saveReport(report, toSarif(verifiedOf(result), headSha));
  return report.status === "failed" ? 1 : 0;
}

async function reviewRemote(): Promise<number> {
  const number = Number(values.pr);
  if (!values.repo || !Number.isInteger(number) || number < 1)
    throw new UsageError("Give --repo owner/repo and --pr NUMBER, or --local");
  const token = process.env["GITHUB_TOKEN"];
  if (!token) throw new UsageError("Set GITHUB_TOKEN");
  const webUrl = `${process.env["GITHUB_SERVER_URL"] ?? "https://github.com"}/${values.repo}`;
  const { report, sarif, walkthrough } = await reviewPullRequest({
    github: new GitHubClient(token, values.repo, number, process.env["GITHUB_API_URL"]),
    repository: values.repo,
    gitRemote: `${webUrl}.git`,
    webUrl,
    gitToken: token,
    configPath: values.config ?? ".github/ai-review.yml",
    overrides: overrides(),
    bot: process.env["DEEP_REVIEW_BOT_LOGIN"] ?? "github-actions[bot]",
    dryRun: values["dry-run"],
    force: values.force,
    telemetry: new Telemetry(values.verbose ? "debug" : "warn"),
    signal: interrupt(),
    createProvider,
  });
  printFindings(report);
  if (values["dry-run"] && walkthrough) console.log(`\n${walkthrough}`);
  await saveReport(report, sarif);
  return report.status === "failed" ? 1 : 0;
}

async function explain(): Promise<number> {
  const file = Bun.file(values.report);
  if (!(await file.exists()))
    throw new UsageError(`No report at ${values.report}. Run a review first, or pass --report`);
  const report = (await file.json()) as ReviewReport;
  const r = report.records.find((x) => x.id === values.finding);
  if (!r)
    throw new UsageError(
      `No finding ${values.finding ?? ""}. Known: ${report.records.map((x) => x.id).join(", ") || "none"}`,
    );
  console.log(`${r.id}  ${r.title}`);
  console.log(`  outcome     ${r.outcome}${r.gate ? ` at gate "${r.gate}"` : ""}`);
  console.log(`  reason      ${r.reason}`);
  console.log(`  location    ${r.path || "none"}${r.line ? `:${r.line}` : ""}`);
  console.log(`  category    ${r.category}, ${r.severity}`);
  console.log(`  proposed by ${r.origin}`);
  console.log(`  evidence    level ${r.evidenceLevel}`);
  for (const e of r.evidence) console.log(`    ${e.id}  ${e.path}:${e.lines} (${e.revision})  ${e.hash.slice(0, 19)}`);
  if (r.verdict) {
    const v = r.verdict;
    console.log(
      `  judge       ${v.verdict}: correctness ${v.technical_correctness}, evidence ${v.evidence_sufficiency}, regression ${v.regression_relevance}, actionability ${v.actionability}`,
    );
    console.log(
      `              in base: ${v.present_in_base}; supports: ${v.supporting_evidence_ids.join(", ") || "none"}; contradicts: ${v.contradicting_evidence_ids.join(", ") || "none"}`,
    );
    console.log(`              ${v.decision_reason}`);
  }
  if (r.quality !== null) console.log(`  quality     ${r.quality}`);
  return 0;
}

async function evaluate(): Promise<number> {
  const scripted = values.provider === "scripted";
  const names = (values.experiment === "all" ? Object.keys(EXPERIMENTS) : [values.experiment]) as Experiment[];
  for (const n of names) if (!(n in EXPERIMENTS)) throw new UsageError(`Unknown experiment ${n}`);
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > 10)
    throw new UsageError("--runs must be a whole number from 1 to 10");
  const least = values["min-surfaced"] === undefined ? null : Number(values["min-surfaced"]) / 100;
  if (least !== null && !(least >= 0 && least <= 1)) throw new UsageError("--min-surfaced must be from 0 to 100");
  const cases = await loadCases(values.dataset);
  const yaml = values.config ? await Bun.file(values.config).text() : null;
  const config = parseConfig(yaml, scripted ? {} : overrides());
  const signal = interrupt();
  let matcher: Matcher | undefined;
  if (!scripted && cases.some((c) => c.defects.some((d) => !d.lines))) {
    const matching = values["match-provider"] ? parseConfig(null, { provider: values["match-provider"] }) : config;
    if (providersOf(config).includes(matching.models.judge.provider))
      console.warn(
        `Warning: ${matching.models.judge.provider} is being measured and also decides which comments are right. Use --match-provider to pick another one.\n`,
      );
    matcher = modelMatcher(createProvider(matching), matching);
  }
  if (!scripted) {
    const ceiling = cases.length * names.length * runs * config.budget["max-cost-usd"];
    console.log(
      `Running ${cases.length} cases, ${names.length} experiment(s), ${runs} run(s) each, against the real API. Judge: ${config.models.judge.provider}/${config.models.judge.model}. Spending limit: $${ceiling.toFixed(2)}`,
    );
  } else console.log("Scripted replies: this checks the pipeline's decisions. It does not measure model quality.\n");

  const report: Record<string, unknown> = {
    engineVersion: ENGINE_VERSION,
    provider: values.provider ?? config.models.provider,
    dataset: values.dataset,
    at: new Date().toISOString(),
  };
  let regressions = 0;
  let tooFew = false;
  for (const name of names) {
    const rounds = Array.from({ length: runs }, (): CaseResult[] => []);
    // Each case has its own repository and budget, so they can run side by side.
    const queue = rounds.flatMap((round) => cases.map((c, i) => [round, i, c] as const)).values();
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (const [round, i, c] of queue) {
          const provider = scripted ? new ScriptedProvider(c.scripted) : createProvider(config);
          const { result: _, ...r } = await runCase(c, name, provider, config, signal, matcher);
          round[i] = r;
        }
      }),
    );
    const results = rounds.flat();
    for (const r of results) {
      const good =
        r.falsePositives === 0 &&
        r.missed.every((m) => m.lostAt === "asked") &&
        r.idleQuestions === 0 &&
        r.wrongAnswers + r.withoutEvidence + r.undisclosed.length + r.wrongOutcomes.length === 0;
      if (!good) regressions++;
      if (name === "full" || names.length === 1) {
        console.log(
          `${good ? "ok  " : "MISS"} ${r.id}${r.falsePositives ? `  false positives: ${r.falsePositives}` : ""}${r.missed.map((m) => (m.lostAt === "asked" ? "  only asked about" : `  missed (${m.lostAt}): ${m.note}`)).join("")}${r.idleQuestions ? `  needless questions: ${r.idleQuestions}` : ""}${r.wrongAnswers ? "  reply handled wrongly" : ""}${r.withoutEvidence ? "  no evidence shown" : ""}${r.undisclosed.length ? `  not named: ${r.undisclosed.join(", ")}` : ""}${r.wrongOutcomes.length ? `  ended wrongly: ${r.wrongOutcomes.join("; ")}` : ""}`,
        );
      }
    }
    const m = { ...summarise(results), stability: stability(rounds) };
    const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
    console.log(
      `${name.padEnd(14)} precision ${pct(m.precision)} (at least ${pct(m.precisionAtLeast)})  recall ${pct(m.recall)}  high-severity recall ${pct(m.highSeverityRecall)}  F0.5 ${m.f05?.toFixed(3) ?? "n/a"}  clean ${pct(m.cleanWithoutFindings)}  invalid refs ${m.invalidReferences}  median $${(m.medianCostMicros / 1e6).toFixed(4)}`,
    );
    const lost = Object.entries(m.lostAt).map(([gate, n]) => `${n} at "${gate}"`);
    console.log(
      `${"".padEnd(14)} critical and high-severity defects that a person gets to see: ${pct(m.highSeveritySurfaced)}${lost.length > 0 ? `. Lost: ${lost.join(", ")}` : ""}. Needless questions: ${m.idleQuestions}`,
    );
    // A share of nothing proves nothing, so a set without serious defects does not pass either.
    if (least !== null && (m.highSeveritySurfaced ?? -1) < least) tooFew = true;
    if (m.judgePrecision !== null || m.judgeRecall !== null)
      console.log(`${"".padEnd(14)} judge alone: precision ${pct(m.judgePrecision)}  recall ${pct(m.judgeRecall)}`);
    if (m.stability !== null)
      console.log(`${"".padEnd(14)} same result in all ${runs} runs: ${pct(m.stability)} of cases`);
    const limits = sweep(results);
    if (!scripted && limits.some((l) => l.findings > 0)) {
      console.log(`${"".padEnd(14)} with another min-quality-score:`);
      for (const l of limits)
        console.log(
          `${"".padEnd(16)} ${l.minQuality}: ${l.findings} finding(s), precision ${pct(l.precision)} (at least ${pct(l.precisionAtLeast)}), keeps ${pct(l.kept)} of the right ones`,
        );
    }
    report[name] = { metrics: m, sweep: limits, cases: results };
  }
  const path = join("evals/reports", `${values.provider ?? config.models.provider}-${Date.now()}.json`);
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, JSON.stringify(report, null, 2));
  console.log(`\nReport: ${path}`);
  if (tooFew) {
    console.error(`Fewer critical and high-severity defects reached a person than --min-surfaced asks for`);
    return 1;
  }
  // Scripted runs have known answers for the full pipeline, so a difference is a regression.
  return scripted && values.experiment === "full" && regressions > 0 ? 1 : 0;
}

/** Says what a budget covers. No model is called, so it costs nothing and says nothing about findings. */
async function replayHistory(): Promise<number> {
  const limit = Number(values.limit ?? 30);
  if (!values.repo || !Number.isInteger(limit) || limit < 1)
    throw new UsageError("Give --repo DIR and, if you like, --limit N");
  const dir = values.repo;
  const config = parseConfig(values.config ? await Bun.file(values.config).text() : null, overrides());
  // It costs time and no money, so it does not matter here.
  config.verification["type-analysis"] = false;
  const signal = interrupt();
  const rows: Replayed[] = [];
  const queue = (await codeCommits(dir, limit)).values();
  const worker = async () => {
    for (const c of queue)
      rows.push(await replay(await GitRepo.local(dir, signal), c, config, new StandInProvider(), signal));
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  console.log(
    `${rows.length} commits, up to $${config.budget["max-cost-usd"]} and ${config.budget["max-model-calls"]} calls each. The replies are stand-ins, so this only measures cost and coverage.\n`,
  );
  for (const s of bySize(rows)) {
    if (s.commits > 0)
      console.log(
        `${s.size.padEnd(16)} ${String(s.commits).padStart(4)} commits  ${String(s.incomplete).padStart(4)} incomplete  mean $${(s.meanCostMicros / 1e6).toFixed(3)}  ${s.meanCalls.toFixed(1)} calls`,
      );
  }
  if (values.output) await Bun.write(values.output, JSON.stringify(rows, null, 2));
  return 0;
}

async function importCases(): Promise<number> {
  const { format, input, output } = values;
  const limit = values.limit === undefined ? Infinity : Number(values.limit);
  if (!format || !(format in FORMATS) || !input || !output || !(limit > 0))
    throw new UsageError(`Give --format ${Object.keys(FORMATS).join("|")}, --input DIR and --output DIR`);
  const token = process.env["GITHUB_TOKEN"];
  if (!token) throw new UsageError("Set GITHUB_TOKEN. Any token that can read public repositories will do");
  const client = (repository: string, number: number) =>
    new GitHubClient(token, repository, number, process.env["GITHUB_API_URL"]);
  const lookup: Lookup = {
    pullRequest: async (repository, number) => {
      const pr = await client(repository, number).pullRequest();
      return { title: pr.title, body: pr.body, base: pr.baseSha, head: pr.headSha };
    },
    mergeBase: (repository, base, head) => client(repository, 0).mergeBase(base, head),
  };
  let skipped = 0;
  const written = await importBenchmark(format as Format, input, output, limit, lookup, (id, reason) => {
    skipped++;
    console.error(`skipped ${id}: ${reason}`);
  });
  console.log(`Wrote ${written} case(s) to ${output}${skipped ? `, skipped ${skipped}` : ""}`);
  return written > 0 ? 0 : 1;
}

async function validateConfig(): Promise<number> {
  const path = positionals[2] ?? ".github/ai-review.yml";
  const file = Bun.file(path);
  if (!(await file.exists())) throw new UsageError(`${path} does not exist`);
  const config = parseConfig(await file.text());
  console.log(`${path} is valid: profile ${config.review.profile}, up to $${config.budget["max-cost-usd"]} per review`);
  return 0;
}

async function main(): Promise<number> {
  const [command, sub] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  if (command === "review") return values.local ? reviewLocal() : reviewRemote();
  if (command === "explain") return explain();
  if (command === "evaluate") return evaluate();
  if (command === "replay") return replayHistory();
  if (command === "import") return importCases();
  if (command === "config" && sub === "validate") return validateConfig();
  throw new UsageError(`Unknown command: ${positionals.join(" ")}`);
}

try {
  process.exit(await main());
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  if (error instanceof UsageError) console.error(`\n${USAGE}`);
  process.exit(error instanceof UsageError ? 2 : 1);
}
