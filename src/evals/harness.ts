import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import { CATEGORIES, type ApprovedFinding } from "../contracts.ts";
import { configDigest } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import { GitRepo } from "../git/repo.ts";
import type { ModelProvider } from "../models/provider.ts";
import { FULL_PIPELINE, runPipeline, type Features, type PipelineResult } from "../orchestrator/pipeline.ts";
import { evidenceView } from "../telemetry/report.ts";
import { Telemetry } from "../telemetry/telemetry.ts";
import { POLICY_VERSION } from "../version.ts";
import type { Matcher } from "./matcher.ts";
import type { ScriptedFinding } from "./scripted.ts";

export const CaseSchema = z.object({
  description: z.string(),
  tags: z.array(z.string()).default([]),
  /** Where the code is, for cases without base/ and head/ directories. */
  source: z
    .object({ repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/), base: z.string(), head: z.string() })
    .optional(),
  pullRequest: z.object({ title: z.string(), body: z.string().default("") }),
  /** Reference defects. An empty list means that the change is clean. */
  defects: z.array(
    z.object({
      /** Without a place, a model decides from the note whether a comment describes this defect. */
      path: z.string().optional(),
      side: z.enum(["LEFT", "RIGHT"]).default("RIGHT"),
      lines: z.tuple([z.int(), z.int()]).optional(),
      severity: z.enum(["critical", "high", "medium", "low"]),
      note: z.string(),
    }),
  ),
  /** Repository conventions, as they would come from the target branch. */
  rules: z.string().default(""),
  /** A comment from an earlier review with a reply that gives a reason, and what has to come of it. */
  earlier: z
    .object({
      path: z.string(),
      line: z.int(),
      symbol: z.string().default(""),
      category: z.enum(CATEGORIES),
      text: z.string(),
      reply: z.string(),
      withdrawn: z.boolean(),
    })
    .optional(),
  /** Changed files that nobody can review, and that the summary has to name. */
  unread: z.array(z.string()).default([]),
  /** Whether the change is one that needs explaining. Without this, nobody is asked, so that it does not add to the cost. */
  walkthrough: z.boolean().optional(),
  scripted: z.array(z.custom<ScriptedFinding>()).default([]),
});
export type CaseFile = z.infer<typeof CaseSchema>;
export type EvalCase = CaseFile & { id: string; dir: string };

export async function loadCases(dataset: string): Promise<EvalCase[]> {
  const out: EvalCase[] = [];
  for (const entry of (await readdir(dataset, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = join(dataset, entry.name);
    const file = Bun.file(join(dir, "case.json"));
    if (entry.isDirectory() && (await file.exists()))
      out.push({ ...CaseSchema.parse(await file.json()), id: entry.name, dir });
  }
  if (out.length === 0) throw new Error(`No cases found in ${dataset}`);
  return out;
}

/** One step per architectural claim, so each stage has to earn its cost. */
export const EXPERIMENTS = {
  baseline: {
    features: { context: false, verification: false, judge: false, directReview: false, overview: false },
    config: {},
  },
  context: {
    features: { context: true, verification: false, judge: false, directReview: false, overview: false },
    config: {},
  },
  verified: {
    features: { context: true, verification: true, judge: false, directReview: false, overview: false },
    config: {},
  },
  judged: {
    features: { directReview: false, overview: false },
    config: { counterexamples: "off", "second-judge": "off" },
  },
  adversarial: { features: { directReview: false, overview: false }, config: {} },
  direct: { features: { overview: false }, config: {} },
  full: { features: {}, config: {} },
  /** The same, but the judge names its verdict before it gives its reasons. */
  "verdict-first": { features: { verdictFirst: true }, config: {} },
  /** The comparison that matters: one pass of the strong model with the same context. */
  "single-strong": {
    features: { verification: false, judge: false, directReview: false, overview: false, discovery: "direct-reviewer" },
    config: {},
  },
} as const satisfies Record<string, { features: Partial<Features>; config: Partial<Config["verification"]> }>;
export type Experiment = keyof typeof EXPERIMENTS;

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(
    ["git", "-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args[0]}: ${err}`);
  return out.trim();
}

/** Builds a two-commit repository from the case's base/ and head/ directories. */
export async function materialise(dir: string): Promise<{ path: string; base: string; head: string }> {
  const path = await mkdtemp(join(tmpdir(), "deep-review-case-"));
  await git(path, "init", "-q", "-b", "main");
  const commit = async (from: string) => {
    for (const name of await readdir(path)) if (name !== ".git") await rm(join(path, name), { recursive: true });
    await cp(join(dir, from), path, { recursive: true });
    await git(path, "add", "-A", "-f");
    await git(path, "commit", "-q", "--allow-empty", "-m", from);
    return git(path, "rev-parse", "HEAD");
  };
  return { path, base: await commit("base"), head: await commit("head") };
}

async function openCase(
  c: EvalCase,
  signal: AbortSignal,
): Promise<{ repo: GitRepo; base: string; head: string; dispose: () => Promise<void> }> {
  if (c.source) {
    const { repository, base, head } = c.source;
    const repo = await GitRepo.fetchCommits(
      `https://github.com/${repository}.git`,
      [base, head],
      process.env["GITHUB_TOKEN"] ?? null,
      signal,
    );
    return { repo, base, head, dispose: () => repo.dispose() };
  }
  const { path, base, head } = await materialise(c.dir);
  return {
    repo: await GitRepo.local(path, signal),
    base,
    head,
    dispose: () => rm(path, { recursive: true, force: true }),
  };
}

/**
 * How the judge's own decisions compare with the reference. Precision and recall of the whole pipeline cannot
 * tell a judge that lets everything through from a reviewer that proposes nothing.
 */
export interface JudgeCounts {
  /** Accepted, and at a reference defect. */
  rightAccepts: number;
  /** Accepted, but at no reference defect. */
  wrongAccepts: number;
  /** Rejected or undecided, although it was at a defect that nothing else found. */
  wrongRejects: number;
  rightRejects: number;
}

export interface CaseResult {
  id: string;
  clean: boolean;
  status: PipelineResult["status"];
  truePositives: number;
  falsePositives: number;
  /** Defects without a verified comment, and how far the review got with them. */
  missed: { severity: string; note: string; lostAt: string }[];
  /** Unconfirmed findings at no reference defect. */
  idleQuestions: number;
  defects: number;
  highSeverityDefects: number;
  /** Published findings that point at nothing real. Only possible with verification turned off. */
  invalidReferences: number;
  /** Published findings whose comment would show no evidence. */
  withoutEvidence: number;
  /** Files that should have been named as not reviewed, and were not. */
  undisclosed: string[];
  /** Prepared findings that did not end the way the case says. */
  wrongOutcomes: string[];
  /** Quality scores of what the judge accepted, for trying other limits without another run. */
  scored: { quality: number; right: boolean }[];
  published: { title: string; location: string; matched: boolean }[];
  judge: JudgeCounts;
  /** Replies that ended in the wrong decision, or in none. */
  wrongAnswers: number;
  costMicros: number;
  durationMs: number;
  overruns: number;
}

export async function runCase(
  c: EvalCase,
  experiment: Experiment,
  provider: ModelProvider,
  configured: Config,
  signal: AbortSignal,
  matcher?: Matcher,
): Promise<CaseResult & { result: PipelineResult }> {
  const needsMatcher = c.defects.some((d) => !d.lines);
  if (needsMatcher && !matcher)
    throw new Error(`${c.id} has defects without a position, which takes a model to compare`);
  const work = await openCase(c, signal);
  const telemetry = new Telemetry("error");
  try {
    const setup: { features: Partial<Features>; config: Partial<Config["verification"]> } = EXPERIMENTS[experiment];
    const config: Config = { ...configured, verification: { ...configured.verification, ...setup.config } };
    const result = await runPipeline({
      snapshot: {
        repositoryId: 0,
        repository: `eval/${c.id}`,
        pullRequest: 0,
        baseSha: work.base,
        headSha: work.head,
        mergeBaseSha: work.base,
        configDigest: configDigest(config, c.rules),
        policyVersion: POLICY_VERSION,
      },
      repo: work.repo,
      config,
      rulesText: c.rules,
      provider,
      telemetry,
      signal,
      pullRequest: c.pullRequest,
      ...earlier(c, work.head),
      features: { ...FULL_PIPELINE, walkthrough: c.walkthrough !== undefined, ...setup.features },
    });
    const walkthrough = await result.explain();
    const durationMs = Date.now() - telemetry.startedAt;
    const wrongOutcomes =
      provider.name === "scripted"
        ? c.scripted
            .filter((f) => f.outcome && !result.records.some((r) => r.title === f.title && r.outcome === f.outcome))
            .map((f) => f.title)
        : [];
    if (provider.name === "scripted" && c.walkthrough !== undefined && (walkthrough !== null) !== c.walkthrough)
      wrongOutcomes.push(c.walkthrough ? "no walkthrough" : "walkthrough of a change that explains itself");
    return {
      wrongOutcomes,
      ...score(c, result, needsMatcher ? await described(c, result, matcher!, signal) : new Map<number, number>()),
      durationMs,
      result,
    };
  } finally {
    await work.dispose();
  }
}

function earlier({ earlier: e }: EvalCase, head: string): Partial<Parameters<typeof runPipeline>[0]> {
  if (!e) return {};
  const { reply, withdrawn: _, ...issue } = e;
  const finding = { ...issue, side: "RIGHT" as const, fingerprint: "", commentId: 1, head };
  return { known: [finding], open: [finding], arguments: new Map([[1, { id: 2, author: "maintainer", text: reply }]]) };
}

/** A comment within two lines of a reference defect counts as finding it. Every defect can be found once. */
const TOLERANCE = 2;
const isHigh = (severity: string): boolean => severity === "critical" || severity === "high";

const near = (line: number, [from, to]: readonly [number, number]): boolean =>
  line >= from - TOLERANCE && line <= to + TOLERANCE;

const isAt = (r: PipelineResult["records"][number], defects: EvalCase["defects"]): boolean =>
  defects.some(
    (d) =>
      d.path === r.path && r.line !== null && r.line >= d.lines![0] - TOLERANCE && r.line <= d.lines![1] + TOLERANCE,
  );

/** Only defects with a position count, because dropped findings are not worth a model call to compare. */
function scoreJudge(c: EvalCase, result: PipelineResult, missed: EvalCase["defects"]): JudgeCounts {
  const out: JudgeCounts = { rightAccepts: 0, wrongAccepts: 0, wrongRejects: 0, rightRejects: 0 };
  if (c.defects.some((d) => !d.lines)) return out;
  for (const r of result.records) {
    // Without a verdict, or with a rule's own proof, no judge was asked.
    if (!r.verdict || r.evidenceLevel === "E4") continue;
    if (r.verdict.verdict === "accept") out[isAt(r, c.defects) ? "rightAccepts" : "wrongAccepts"]++;
    else out[isAt(r, missed) ? "wrongRejects" : "rightRejects"]++;
  }
  return out;
}

/** Everything that a person gets to see: verified findings, then unconfirmed ones. */
const commentsOf = (result: PipelineResult): ApprovedFinding[] =>
  [...result.publish, ...result.overflow, ...result.questions].toSorted(
    (a, b) => Number(a.doubt !== undefined) - Number(b.doubt !== undefined),
  );

/** The gate that stopped the finding that got furthest. A better judge does not help with what nobody proposed. */
function lostAt(d: EvalCase["defects"][number], result: PipelineResult): string {
  if (!d.lines) return "unknown";
  const gates = result.records.filter((r) => isAt(r, [d])).map((r) => r.gate || r.outcome);
  return gates.at(-1) ?? "not proposed";
}

/** Which comment describes which defect, for the defects that have no position. */
async function described(
  c: EvalCase,
  result: PipelineResult,
  matcher: Matcher,
  signal: AbortSignal,
): Promise<Map<number, number>> {
  const loose = c.defects.flatMap((d, i) => (d.lines ? [] : [i]));
  const comments = commentsOf(result).map((f) => `${f.title}\n${f.claim}\n${f.triggerCondition}`);
  const pairs = await matcher(
    comments,
    loose.map((i) => c.defects[i]!.note),
    signal,
  );
  return new Map([...pairs].map(([comment, defect]) => [comment, loose[defect]!]));
}

function score(
  c: EvalCase,
  result: PipelineResult,
  pairs: Map<number, number>,
): Omit<CaseResult, "durationMs" | "wrongOutcomes"> {
  const open = [...c.defects];
  const evidence = evidenceView(result.records);
  const published: CaseResult["published"] = [];
  const askedAbout = new Set<EvalCase["defects"][number]>();
  let idleQuestions = 0;
  // Verified findings come first, so a question about the same defect adds nothing.
  for (const [i, f] of commentsOf(result).entries()) {
    const at = open.findIndex((d) =>
      !d.lines
        ? d === c.defects[pairs.get(i) ?? -1]
        : d.path === f.anchor.path &&
          d.side === f.anchor.side &&
          f.anchor.line >= d.lines[0] - TOLERANCE &&
          f.anchor.line <= d.lines[1] + TOLERANCE,
    );
    if (f.doubt !== undefined) {
      if (at >= 0) askedAbout.add(open[at]!);
      else if (!c.defects.some((d) => d.lines && d.path === f.anchor.path && near(f.anchor.line, d.lines)))
        idleQuestions++;
      continue;
    }
    if (at >= 0) open.splice(at, 1);
    published.push({ title: f.title, location: `${f.anchor.path}:${f.anchor.line}`, matched: at >= 0 });
  }
  return {
    id: c.id,
    clean: c.defects.length === 0,
    status: result.status,
    truePositives: published.filter((p) => p.matched).length,
    falsePositives: published.filter((p) => !p.matched).length,
    wrongAnswers: c.earlier && result.answers[0]?.withdrawn !== c.earlier.withdrawn ? 1 : 0,
    judge: scoreJudge(c, result, open),
    missed: open.map((d) => ({
      severity: d.severity,
      note: d.note,
      lostAt: askedAbout.has(d) ? "asked" : lostAt(d, result),
    })),
    idleQuestions,
    defects: c.defects.length,
    highSeverityDefects: c.defects.filter((d) => isHigh(d.severity)).length,
    invalidReferences: commentsOf(result).filter((f) => f.anchor.line === 0).length,
    withoutEvidence: commentsOf(result).filter((f) => !f.verdict.supporting_evidence_ids.some((id) => evidence(id)))
      .length,
    undisclosed: c.unread.filter((path) => !result.coverage.skipped.some((s) => s.check && s.path === path)),
    scored: c.defects.some((d) => !d.lines)
      ? []
      : result.records.flatMap((r) =>
          r.quality !== null &&
          r.evidenceLevel !== "E4" &&
          (r.outcome === "published" || r.outcome === "overflow" || r.gate === "score")
            ? [{ quality: r.quality, right: isAt(r, c.defects) }]
            : [],
        ),
    published,
    costMicros: result.budget.spentMicros,
    overruns: result.budget.reservationOverruns,
  };
}

export interface Metrics {
  cases: number;
  precision: number | null;
  /** With this many findings, the true precision is above this in 95 of 100 cases. */
  precisionAtLeast: number | null;
  recall: number | null;
  highSeverityRecall: number | null;
  /**
   * The same, but an unconfirmed finding counts too, because a person gets to see it. This is the number that says
   * how much slips through.
   */
  highSeveritySurfaced: number | null;
  /** Where the critical and high-severity defects that nobody got to see were lost, by number. */
  lostAt: Record<string, number>;
  idleQuestions: number;
  f05: number | null;
  cleanWithoutFindings: number | null;
  /** Of what the judge accepted, how much was at a reference defect. */
  judgePrecision: number | null;
  /** Of the proposals at a reference defect, how many the judge let through. */
  judgeRecall: number | null;
  invalidReferences: number;
  withoutEvidence: number;
  incompleteCases: number;
  medianCostMicros: number;
  p95DurationMs: number;
  reservationOverruns: number;
}

/**
 * Share of cases that gave the same result in every run. Models do not answer the same way twice, so a difference
 * between two configurations means little when it is smaller than the difference between two runs of one of them.
 */
export function stability(runs: CaseResult[][]): number | null {
  const [first, ...rest] = runs;
  if (!first || rest.length === 0) return null;
  const outcome = (r: CaseResult) => `${r.truePositives}/${r.falsePositives}`;
  return ratio(first.filter((r, i) => rest.every((run) => outcome(run[i]!) === outcome(r))).length, first.length);
}

/** Wilson's score interval, one-sided. A few good results are weak proof, and this says how weak. */
export function lowerBound(right: number, all: number, z = 1.645): number | null {
  if (all === 0) return null;
  const p = right / all;
  const centre = p + (z * z) / (2 * all);
  const spread = z * Math.sqrt((p * (1 - p)) / all + (z * z) / (4 * all * all));
  return Math.max(0, (centre - spread) / (1 + (z * z) / all));
}

export interface SweepRow {
  minQuality: number;
  findings: number;
  precision: number | null;
  precisionAtLeast: number | null;
  /** Of the right findings that the judge accepted, how many this limit keeps. */
  kept: number | null;
}

/** What other quality limits would have published. The answers are recorded, so this needs no model. */
export function sweep(results: CaseResult[], limits = [70, 75, 80, 85, 90, 95]): SweepRow[] {
  const all = results.flatMap((r) => r.scored);
  const right = all.filter((s) => s.right).length;
  return limits.map((minQuality) => {
    const through = all.filter((s) => s.quality >= minQuality);
    const good = through.filter((s) => s.right).length;
    return {
      minQuality,
      findings: through.length,
      precision: ratio(good, through.length),
      precisionAtLeast: lowerBound(good, through.length),
      kept: ratio(good, right),
    };
  });
}

const ratio = (a: number, b: number): number | null => (b === 0 ? null : a / b);
const quantile = (values: number[], q: number): number =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))] ?? 0;

/** Ratios with nothing to divide by are null. A reviewer that publishes nothing has no precision, not a perfect one. */
export function summarise(results: CaseResult[]): Metrics {
  const sum = (pick: (r: CaseResult) => number) => results.reduce((n, r) => n + pick(r), 0);
  const tp = sum((r) => r.truePositives);
  const precision = ratio(tp, tp + sum((r) => r.falsePositives));
  const recall = ratio(
    tp,
    sum((r) => r.defects),
  );
  const high = sum((r) => r.highSeverityDefects);
  const missedHigh = sum((r) => r.missed.filter((m) => isHigh(m.severity)).length);
  const slipped = results.flatMap((r) => r.missed).filter((m) => isHigh(m.severity) && m.lostAt !== "asked");
  const clean = results.filter((r) => r.clean);
  return {
    cases: results.length,
    precision,
    precisionAtLeast: lowerBound(tp, tp + sum((r) => r.falsePositives)),
    recall,
    highSeverityRecall: ratio(high - missedHigh, high),
    highSeveritySurfaced: ratio(high - slipped.length, high),
    lostAt: Object.fromEntries([...Map.groupBy(slipped, (m) => m.lostAt)].map(([gate, all]) => [gate, all.length])),
    idleQuestions: sum((r) => r.idleQuestions),
    f05:
      precision === null || recall === null
        ? null
        : precision + recall === 0
          ? 0
          : (1.25 * precision * recall) / (0.25 * precision + recall),
    cleanWithoutFindings: ratio(clean.filter((r) => r.falsePositives === 0).length, clean.length),
    judgePrecision: ratio(
      sum((r) => r.judge.rightAccepts),
      sum((r) => r.judge.rightAccepts + r.judge.wrongAccepts),
    ),
    judgeRecall: ratio(
      sum((r) => r.judge.rightAccepts),
      sum((r) => r.judge.rightAccepts + r.judge.wrongRejects),
    ),
    invalidReferences: sum((r) => r.invalidReferences),
    withoutEvidence: sum((r) => r.withoutEvidence),
    incompleteCases: results.filter((r) => r.status !== "complete").length,
    medianCostMicros: quantile(
      results.map((r) => r.costMicros),
      0.5,
    ),
    p95DurationMs: quantile(
      results.map((r) => r.durationMs),
      0.95,
    ),
    reservationOverruns: sum((r) => r.overruns),
  };
}
