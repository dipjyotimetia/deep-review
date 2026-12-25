import picomatch from "picomatch";
import { analyseUnit } from "../analysis/static.ts";
import { analyseTypes } from "../analysis/typed.ts";
import { buildUnits } from "../analysis/units.ts";
import { BudgetController, BudgetExhausted } from "../budget/controller.ts";
import { PriceTable } from "../budget/pricing.ts";
import type { Config } from "../config/schema.ts";
import type {
  ApprovedFinding,
  Candidate,
  ChangeUnit,
  FindingRecord,
  JudgedFinding,
  Outcome,
  ReviewSnapshot,
  ReviewStatus,
  VerifiedCandidate,
} from "../contracts.ts";
import { anchorIsValid } from "../diff/anchor.ts";
import { parseDiff, type FileDiff } from "../diff/parser.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { verifyStructure } from "../evidence/verifier.ts";
import { MAX_FILE_BYTES, type GitRepo } from "../git/repo.ts";
import { adjudicate, provenFinding, type JudgeContext } from "../judge/judge.ts";
import { ModelGateway, ModelUnavailable } from "../models/gateway.ts";
import type { ModelProvider } from "../models/provider.ts";
import { applyLimits, applyPolicy, byImportance } from "../policy/publication.ts";
import { cluster, sameIssue, type Issue } from "../ranking/dedupe.ts";
import { semanticRerank } from "../ranking/rerank.ts";
import { linterFindings, type LinterResult } from "../report/sarif-import.ts";
import type { KnownFinding } from "../github/metadata.ts";
import type { Argument } from "../github/replies.ts";
import { recheck, type Answer, type FixedFinding, type Rechecks } from "./revalidate.ts";
import type { Plan } from "../reproduce/contracts.ts";
import { writeTests } from "../reproduce/plan.ts";
import { Retriever, type EvidenceBundle } from "../retrieval/retriever.ts";
import { generateFindings, packageUnits, planPasses, type GenerationContext, type WorkPackage } from "../reviewers/generate.ts";
import { EvidenceRenderer } from "../reviewers/prompt.ts";
import { redactSecrets } from "../security/text.ts";
import type { Telemetry } from "../telemetry/telemetry.ts";

/** Lets the evaluation harness measure what each stage is worth. Reviews always use FULL_PIPELINE. */
export interface Features {
  context: boolean;
  verification: boolean;
  judge: boolean;
  directReview: boolean;
  /** Model role that makes the first pass. */
  discovery: "generator" | "direct-reviewer";
}

export const FULL_PIPELINE: Features = {
  context: true,
  verification: true,
  judge: true,
  directReview: true,
  discovery: "generator",
};

export interface PipelineInput {
  snapshot: ReviewSnapshot;
  repo: GitRepo;
  config: Config;
  rulesText: string;
  provider: ModelProvider;
  telemetry: Telemetry;
  signal: AbortSignal;
  pullRequest: { title: string; body: string };
  /** Head commit of the last complete review. Only what changed since then is reviewed. */
  since?: string | null;
  /** Findings that already have a comment. */
  known?: KnownFinding[];
  /** Those of them that nobody has resolved yet. They are checked again. */
  open?: KnownFinding[];
  /** Replies to them that give a reason, by comment. */
  arguments?: ReadonlyMap<number, Argument>;
  /** Results of linters that ran elsewhere. */
  linters?: LinterResult[];
  features?: Features;
  retryBackoffMs?: number;
}

export interface Coverage {
  filesChanged: number;
  filesExcluded: number;
  filesEligible: number;
  filesReviewed: number;
  unitsEligible: number;
  unitsReviewed: number;
  /** Units that an incremental review left alone. */
  unitsUnchangedSinceLastReview: number;
  skipped: { path: string; reason: string }[];
}

export interface PipelineResult {
  status: Extract<ReviewStatus, "complete" | "partial" | "failed">;
  statusReasons: string[];
  publish: ApprovedFinding[];
  overflow: ApprovedFinding[];
  fixed: FixedFinding[];
  /** What the replies came to. */
  answers: Answer[];
  /** Tests that could show published findings. */
  tests: Plan["tests"];
  records: FindingRecord[];
  coverage: Coverage;
  budget: BudgetController["state"];
  files: Map<string, FileDiff>;
}

/** Judging needs calls too, so discovery cannot use them all. */
const DISCOVERY_CALL_SHARE = 0.6;

export async function runPipeline(input: PipelineInput): Promise<PipelineResult> {
  const { snapshot, repo, config, telemetry, signal } = input;
  const features = input.features ?? FULL_PIPELINE;
  const partial = new Set<string>();
  const records: FindingRecord[] = [];

  const maxCostMicros = Math.floor(config.budget["max-cost-usd"] * 1_000_000);
  const budget = new BudgetController({
    maxCostMicros,
    discoveryCostMicros: features.judge ? Math.floor(maxCostMicros * config.budget["discovery-share"]) : maxCostMicros,
    maxModelCalls: config.budget["max-model-calls"],
    maxEscalations: config.budget["max-escalations"],
    maxConcurrentCalls: config.budget["max-concurrency"],
  });
  const gateway = new ModelGateway(input.provider, budget, new PriceTable(config.models.pricing), telemetry, signal, input.retryBackoffMs);
  const store = new EvidenceStore(repo, { head: snapshot.headSha, base: snapshot.mergeBaseSha }, config.security["redact-secrets"]);

  // --- What changed -------------------------------------------------------
  const allFiles = await telemetry.span("diff.parse", async () => parseDiff(await repo.diff(snapshot.mergeBaseSha, snapshot.headSha)));
  const coverage: Coverage = {
    filesChanged: allFiles.length,
    filesExcluded: 0,
    filesEligible: 0,
    filesReviewed: 0,
    unitsEligible: 0,
    unitsReviewed: 0,
    unitsUnchangedSinceLastReview: 0,
    skipped: [],
  };
  const files = await eligibleFiles(allFiles, input, coverage, partial);
  const units = await telemetry.span("changes.classify", () => classify(files, input, coverage));
  const unitsById = new Map(units.map((u) => [u.id, u]));
  const filesByPath = new Map(files.map((f) => [f.newPath, f]));
  const retriever = new Retriever(repo, store, config.context, { near: files.map((f) => f.newPath), excluded: excludes(config) });
  const renderer = new EvidenceRenderer(store, files);

  // --- Evidence -----------------------------------------------------------
  const bundles = new Map<string, EvidenceBundle>();
  await telemetry.span("context.retrieve", async () => {
    await pool(units, 8, async (unit) => {
      if (signal.aborted) return;
      const bundle = await retriever.retrieve(unit, features.context);
      if (bundle.truncated) partial.add("some changes were too long to show in full");
      bundles.set(unit.id, bundle);
    });
  });
  const shown = new Map<string, Set<string>>(units.map((u) => [u.id, new Set((bundles.get(u.id)?.change ?? []).map((e) => e.id))]));

  // --- Hypotheses ---------------------------------------------------------
  const candidates: Candidate[] = [];
  const collect = (found: Omit<Candidate, "id">[]) => {
    for (const f of found) candidates.push({ ...f, id: `F-${String(candidates.length + 1).padStart(3, "0")}` });
  };
  if (features.verification) {
    await telemetry.span("static.analyse", async () => {
      for (const unit of units) {
        const bundle = bundles.get(unit.id);
        if (bundle) collect(analyseUnit(unit, bundle));
      }
      if (config.verification["type-analysis"]) collect(await analyseTypes(units, bundles, repo, snapshot.headSha, telemetry, signal));
      collect(linterFindings(input.linters ?? [], units, bundles));
    });
  }
  const discovery = await telemetry.span("llm.generate", () =>
    discover({ input, features, units, bundles, shown, gateway, renderer, partial, collect }),
  );
  coverage.unitsReviewed = discovery.reviewed.size;
  const eligibleByPath = Map.groupBy(units, (u) => u.path);
  coverage.filesReviewed = files.filter((f) => (eligibleByPath.get(f.newPath) ?? []).every((u) => discovery.reviewed.has(u.id))).length;
  telemetry.count("review_findings_discovered_total", candidates.length);

  const record = (c: Candidate & Partial<VerifiedCandidate & JudgedFinding & ApprovedFinding>, outcome: Outcome, gate: string, reason: string) => {
    records.push(toRecord(c, outcome, gate, reason, store));
    if (outcome !== "published" && outcome !== "overflow") telemetry.log("debug", "finding dropped", { id: c.id, outcome, gate });
  };

  // --- Structural verification --------------------------------------------
  const verified: VerifiedCandidate[] = [];
  await telemetry.span("evidence.verify", async () => {
    for (const c of candidates) {
      const result = await verifyStructure(c, { store, retriever, units: unitsById, files: filesByPath, config, shown });
      if (result.ok) verified.push(result.finding);
      else if (!features.verification) verified.push(unverified(c, unitsById));
      else {
        record(c, "rejected", result.gate, result.reason);
        telemetry.count(result.gate === "anchor" ? "review_anchor_validation_failures_total" : "review_evidence_validation_failures_total");
      }
    }
  });

  const known = input.known ?? [];
  const fresh = verified.filter((v) => {
    if (!known.some((k) => sameIssue(k, issueOf(v)))) return true;
    record(v, "duplicate", "already-reported", "an earlier review already commented on this");
    return false;
  });

  // --- Independent judgement ----------------------------------------------
  fresh.sort((a, b) => b.priority - a.priority);
  const clusters = cluster(fresh, issueOf);
  const accepted: JudgedFinding[] = [];
  await telemetry.span("llm.judge", async () => {
    const judging: JudgeContext = { gateway, budget, store, retriever, renderer, config, rulesText: input.rulesText, cacheSystem: clusters.length >= 3 };
    await pool(clusters, config.budget["max-concurrency"], async (group) => {
      // If the representative fails, one other wording of the issue gets a chance.
      for (const [i, c] of group.entries()) {
        const settled = accepted.some((a) => a !== undefined && group.some((g) => g.id === a.id));
        if (settled) {
          record(c, "duplicate", "cluster", "describes the same root cause as another finding");
          continue;
        }
        if (i > 1) {
          record(c, "rejected", "cluster", "two versions of this finding were already turned down");
          continue;
        }
        if (c.deterministicProof || !features.judge) {
          accepted.push(provenFinding(c));
          continue;
        }
        try {
          const result = await adjudicate(c, bundles.get(c.unitId)!, judging);
          if (result.outcome === "accepted") accepted.push(result.finding);
          else {
            if (result.gate === "second-judge") telemetry.count("review_judge_disagreements_total");
            if (result.gate === "second-judge" && result.finding?.judgements === 1) partial.add("some critical findings could not get a required second opinion");
            record(result.finding ?? c, result.outcome, result.gate, result.reason);
          }
        } catch (error) {
          // No judgement, no comment.
          const why = interruption(error, signal);
          partial.add(`some findings could not be judged: ${why}`);
          record(c, "abstained", "judge-unavailable", why);
        }
      }
    });
  });

  // --- Earlier findings ---------------------------------------------------
  const rechecks: Rechecks = { fixed: [], answers: [] };
  const replies = input.arguments ?? new Map<number, Argument>();
  const again = (input.open ?? []).filter((f) => config.review["resolve-fixed"] || replies.has(f.commentId));
  // The number of checks is limited, and somebody is waiting for an answer to these.
  again.sort((a, b) => Number(replies.has(b.commentId)) - Number(replies.has(a.commentId)));
  if (again.length > 0) {
    try {
      await telemetry.span("findings.revalidate", () => recheck(again, { repo, headSha: snapshot.headSha, gateway, config, excluded: excludes(config), arguments: replies }, rechecks));
    } catch (error) {
      // They stay open, which is what the comment already says.
      telemetry.log("info", "earlier findings were not checked again", { reason: interruption(error, signal) });
    }
  }

  // --- Policy, ranking and limits -----------------------------------------
  let approved: ApprovedFinding[] = [];
  await telemetry.span("policy.evaluate", async () => {
    for (const f of accepted) {
      const result = applyPolicy(f, config);
      if (!result.ok) record(f, "suppressed", result.gate, result.reason);
      else if (features.verification && !anchorIsValid(f.anchor, filesByPath.get(f.anchor.path))) record(f, "suppressed", "anchor", "the position is outside the diff");
      // Reworded, and moved too far to be recognised before judging. The source line gives it away.
      else if (known.some((k) => k.fingerprint === result.finding.fingerprint)) record(result.finding, "duplicate", "already-reported", "an earlier review already commented on this");
      else approved.push(result.finding);
    }
  });
  await telemetry.span("findings.rank", async () => {
    approved.sort(byImportance);
    // Judging can narrow two hypotheses down to the same defect, so duplicates are checked again.
    approved = cluster(approved, issueOf).map(([first, ...rest]) => {
      for (const d of rest) record(d, "duplicate", "final", "describes the same root cause as another finding");
      return first!;
    });
    if (config.verification["semantic-rerank"] && approved.length > 2 && features.judge) {
      try {
        const { kept, duplicates } = await semanticRerank(approved, gateway, config);
        for (const d of duplicates) record(d, "duplicate", "rerank", "fixing another finding also fixes this one");
        approved = kept;
      } catch {
        telemetry.log("info", "semantic rerank skipped");
      }
    }
  });
  const { publish, overflow } = applyLimits(approved, config);

  const tests: Plan["tests"] = [];
  if (config.reproduction.enabled) {
    const context = (f: ApprovedFinding) => {
      const bundle = bundles.get(f.unitId);
      return bundle ? [...bundle.change, ...bundle.context] : [];
    };
    try {
      await telemetry.span("reproduction.write", () => writeTests(publish, context, gateway, renderer, config, tests));
    } catch (error) {
      // A finding does not depend on its test.
      telemetry.log("info", "some tests were not written", { reason: interruption(error, signal) });
    }
  }
  for (const f of publish) record(f, "published", "", f.verdict.decision_reason);
  for (const f of overflow) record(f, "overflow", "limit", "over the comment limit");

  for (const outcome of ["rejected", "abstained", "duplicate", "published"] as const) {
    const name = outcome === "duplicate" ? "review_duplicate_findings_total" : `review_findings_${outcome}_total`;
    telemetry.count(name, records.filter((r) => r.outcome === outcome).length);
  }
  if (budget.state.refusedRequests > 0) telemetry.count("review_budget_exhausted_total");

  const nothingWorked = discovery.planned > 0 && discovery.succeeded === 0;
  return {
    status: nothingWorked ? "failed" : partial.size > 0 ? "partial" : "complete",
    statusReasons: [...partial],
    publish,
    overflow,
    ...rechecks,
    tests,
    records,
    coverage,
    budget: budget.state,
    files: filesByPath,
  };
}

export const issueOf = (f: VerifiedCandidate): Issue => ({
  path: f.anchor.path,
  line: f.anchor.line,
  side: f.anchor.side,
  symbol: f.symbol,
  category: f.category,
  text: `${f.title} ${f.claim} ${f.rootCause}`,
});

function excludes(config: Config): (path: string) => boolean {
  const patterns = config.paths.exclude;
  return patterns.length > 0 ? picomatch(patterns, { dot: true }) : () => false;
}

/** Tools announce themselves in the first lines. See https://go.dev/s/generatedcode */
const GENERATED = /@generated\b|\bcode generated\b.*\bdo not edit\b|<auto-generated\b/i;
const HEADER_LINES = 5;

/**
 * Only the target side's word counts. Otherwise a pull request could hide code from the review by calling it
 * generated. A migration is reviewed whoever wrote it, because it changes real data.
 */
async function isGenerated(file: FileDiff, input: PipelineInput): Promise<boolean> {
  if (file.status === "added" || /migrat/i.test(file.newPath)) return false;
  const before = await input.repo.read(input.snapshot.mergeBaseSha, file.oldPath);
  return before !== null && GENERATED.test(before.split("\n", HEADER_LINES).join("\n"));
}

async function eligibleFiles(all: FileDiff[], input: PipelineInput, coverage: Coverage, partial: Set<string>): Promise<FileDiff[]> {
  const excluded = excludes(input.config);
  const out: FileDiff[] = [];
  for (const file of all) {
    if (excluded(file.newPath)) {
      coverage.filesExcluded++;
      continue;
    }
    if (file.binary || file.hunks.length === 0) continue;
    const deleted = file.status === "deleted";
    const sha = deleted ? input.snapshot.mergeBaseSha : input.snapshot.headSha;
    const entry = (await input.repo.tree(sha)).get(deleted ? file.oldPath : file.newPath);
    // Links and submodules are not in the tree listing, and there is no code to review in them.
    if (!entry) continue;
    if (entry.size > MAX_FILE_BYTES) {
      coverage.filesEligible++;
      coverage.skipped.push({ path: file.newPath, reason: "file is too large" });
      partial.add("some files were too large to analyse");
      continue;
    }
    if (await isGenerated(file, input)) {
      coverage.filesExcluded++;
      continue;
    }
    coverage.filesEligible++;
    out.push(file);
  }
  return out;
}

async function classify(files: FileDiff[], input: PipelineInput, coverage: Coverage): Promise<ChangeUnit[]> {
  const { repo, snapshot } = input;
  const found: Omit<ChangeUnit, "id">[] = [];
  await Promise.all([repo.preload(snapshot.headSha, files.map((f) => f.newPath)), repo.preload(snapshot.mergeBaseSha, files.map((f) => f.oldPath))]);
  for (const file of files) found.push(...(await buildUnits(file, repo, snapshot.mergeBaseSha, snapshot.headSha)));

  let kept = found;
  if (input.since) {
    const recent: Omit<ChangeUnit, "id">[] = [];
    for (const file of parseDiff(await repo.diff(input.since, snapshot.headSha))) {
      if (!file.binary && file.hunks.length > 0) recent.push(...(await buildUnits(file, repo, input.since, snapshot.headSha)));
    }
    const touched = new Set(recent.map((u) => `${u.path}\0${u.symbol}`));
    const names = new Set(recent.map((u) => u.symbol.split(".").at(-1)!).filter(Boolean));
    // A unit is reviewed again when it changed, or when something it uses did.
    kept = found.filter((u) => touched.has(`${u.path}\0${u.symbol}`) || u.dependencies.some((d) => names.has(d)));
    coverage.unitsUnchangedSinceLastReview = found.length - kept.length;
  }
  coverage.unitsEligible = kept.length;
  return kept.map((u, i) => ({ ...u, id: `U-${String(i + 1).padStart(3, "0")}` }));
}

interface DiscoveryArgs {
  input: PipelineInput;
  features: Features;
  units: ChangeUnit[];
  bundles: Map<string, EvidenceBundle>;
  shown: Map<string, Set<string>>;
  gateway: ModelGateway;
  renderer: EvidenceRenderer;
  partial: Set<string>;
  collect: (found: Omit<Candidate, "id">[]) => void;
}

async function discover(args: DiscoveryArgs): Promise<{ planned: number; succeeded: number; reviewed: Set<string> }> {
  const { input, features, units, bundles, shown, partial } = args;
  const { config } = input;
  const packages = packageUnits(units, bundles, config.context["max-tokens-per-unit"]);
  type Call = { pkg: WorkPackage; categories: ReturnType<typeof planPasses>[number]; role: "generator" | "direct-reviewer" };
  const calls: Call[] = [];
  const pending = new Map<string, number>();
  const plan = (pkg: WorkPackage, categories: Call["categories"], role: Call["role"]) => {
    calls.push({ pkg, categories, role });
    if (role === features.discovery) for (const u of pkg.units) pending.set(u.id, (pending.get(u.id) ?? 0) + 1);
  };
  // Packages come riskiest first, and each is finished before the next. When a limit cuts the list, some code is
  // fully reviewed, instead of all of it being half reviewed.
  for (const pkg of packages) {
    const ids = pkg.evidence.map((e) => e.id);
    for (const u of pkg.units) for (const id of ids) shown.get(u.id)?.add(id);
    const passes = planPasses(pkg, config);
    for (const categories of passes) plan(pkg, categories, features.discovery);
    // The strong model reads high-risk code itself. Otherwise a defect the cheap one misses would never reach the judge.
    const direct = features.directReview && features.discovery === "generator" && pkg.highRisk;
    if (direct && passes.length > 0) plan(pkg, passes.flat(), "direct-reviewer");
  }

  const limit = features.judge ? Math.max(1, Math.floor(config.budget["max-model-calls"] * DISCOVERY_CALL_SHARE)) : config.budget["max-model-calls"];
  const allowed = calls.slice(0, limit);
  if (allowed.length < calls.length) partial.add("the change is larger than the model call limit allows");

  const reviewed = new Set<string>(units.filter((u) => !pending.has(u.id)).map((u) => u.id));
  let succeeded = 0;
  // Collected in plan order, so that the same replies always give the same finding IDs.
  const results: Omit<Candidate, "id">[][] = allowed.map(() => []);
  await pool([...allowed.entries()], config.budget["max-concurrency"], async ([i, call]) => {
    const ctx: GenerationContext = {
      gateway: args.gateway,
      renderer: args.renderer,
      config,
      rulesText: input.rulesText,
      pullRequest: input.pullRequest,
      cacheSystem: allowed.filter((c) => c.role === call.role).length >= 3,
    };
    try {
      results[i] = await generateFindings(call.pkg, call.categories, call.role, ctx);
      succeeded++;
      // A missing second look makes the review partial, but the code was still reviewed.
      if (call.role !== features.discovery) return;
      for (const u of call.pkg.units) {
        const left = pending.get(u.id)! - 1;
        pending.set(u.id, left);
        if (left === 0) reviewed.add(u.id);
      }
    } catch (error) {
      const what = call.role === "direct-reviewer" ? "a direct review of high-risk code" : "part of the change";
      partial.add(`${what} was not completed: ${interruption(error, input.signal)}`);
    }
  });
  for (const found of results) args.collect(found);
  return { planned: calls.length, succeeded, reviewed };
}

/** Turns expected failures into a reason. Anything else is a bug and must not be hidden. */
function interruption(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return "the review ran out of time or was cancelled";
  if (error instanceof BudgetExhausted) return error.limit === "calls" ? "the model call limit was reached" : "the cost limit was reached";
  if (error instanceof ModelUnavailable) return error.message;
  throw error;
}

async function pool<T>(items: T[], size: number, run: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values();
  const worker = async () => {
    for (const item of queue) await run(item);
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
}

/** Only for ablation runs: keeps a finding that failed verification so that its cost in precision can be measured. */
function unverified(c: Candidate, units: Map<string, ChangeUnit>): VerifiedCandidate {
  const unit = units.get(c.unitId)!;
  return { ...c, anchor: { path: unit.path, line: 0, side: "RIGHT", text: c.anchorQuote }, symbol: unit.symbol, priority: 0 };
}

function toRecord(
  c: Candidate & Partial<VerifiedCandidate & JudgedFinding & ApprovedFinding>,
  outcome: Outcome,
  gate: string,
  reason: string,
  store: EvidenceStore,
): FindingRecord {
  const { missing_evidence: _, ...verdict } = c.verdict ?? { missing_evidence: [] };
  return {
    id: c.id,
    origin: c.origin,
    outcome,
    gate,
    reason: redactSecrets(reason),
    title: redactSecrets(c.title),
    category: c.category,
    severity: c.finalSeverity ?? c.verdict?.verified_severity ?? c.severity,
    path: c.anchor?.path ?? "",
    line: c.anchor?.line ?? null,
    evidence: c.evidenceIds
      .map((id) => store.get(id))
      .filter((e) => e !== undefined)
      .map((e) => ({ id: e.id, path: e.path, revision: e.revision, lines: `${e.startLine}-${e.endLine}`, hash: e.contentHash })),
    verdict: c.verdict ? { ...(verdict as FindingRecord["verdict"] & object), decision_reason: redactSecrets(c.verdict.decision_reason) } : null,
    evidenceLevel: c.evidenceLevel ?? (c.anchor ? "E1" : "E0"),
    quality: c.quality ?? null,
    fingerprint: c.fingerprint ?? null,
  };
}
