import { analyseUnit } from "../analysis/static.ts";
import { analyseTypes } from "../analysis/typed.ts";
import { BudgetController, BudgetExhausted } from "../budget/controller.ts";
import { PriceTable } from "../budget/pricing.ts";
import type { Config } from "../config/schema.ts";
import {
  isSerious,
  SEVERITY_RANK,
  type ApprovedFinding,
  type Candidate,
  type ChangeUnit,
  type FindingRecord,
  type JudgedFinding,
  type Outcome,
  type ReviewSnapshot,
  type ReviewStatus,
  type VerifiedCandidate,
} from "../contracts.ts";
import { anchorIsValid } from "../diff/anchor.ts";
import { parseDiff, type FileDiff } from "../diff/parser.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { verifyStructure } from "../evidence/verifier.ts";
import type { GitRepo } from "../git/repo.ts";
import { batches } from "../judge/batches.ts";
import { adjudicate, provenFinding, type JudgeCase, type JudgeContext } from "../judge/judge.ts";
import { ModelGateway, ModelUnavailable } from "../models/gateway.ts";
import type { ModelProvider } from "../models/provider.ts";
import { applyLimits, applyPolicy, asQuestion, byImportance, exactly, fingerprintOf } from "../policy/publication.ts";
import { cluster, nextFingerprint, sameIssue, sameSpot, similarity, type Issue } from "../ranking/dedupe.ts";
import { semanticRerank } from "../ranking/rerank.ts";
import { linterFindings, type LinterResult } from "../report/sarif-import.ts";
import type { KnownFinding } from "../github/metadata.ts";
import type { Argument } from "../github/replies.ts";
import { interruption, pool } from "./control.ts";
import { classify, eligibleFiles, excludes, onlyProse, type Coverage } from "./coverage.ts";
import { discover } from "./discovery.ts";
import { rejectedText, wasRejected, type Progress, type Rejected, type Resume } from "./progress.ts";
import { recheck, type Answer, type FixedFinding, type Rechecks } from "./revalidate.ts";
import type { Plan } from "../reproduce/contracts.ts";
import { writeTests } from "../reproduce/plan.ts";
import { Retriever, type EvidenceBundle } from "../retrieval/retriever.ts";
import { EvidenceRenderer } from "../reviewers/prompt.ts";
import { needsExplaining, writeWalkthrough, type Walkthrough } from "../walkthrough/write.ts";
import { redactSecrets } from "../security/text.ts";
import type { Telemetry } from "../telemetry/telemetry.ts";

/** Lets the evaluation harness measure what each stage is worth. Reviews always use FULL_PIPELINE. */
export interface Features {
  context: boolean;
  verification: boolean;
  judge: boolean;
  directReview: boolean;
  /** One pass that compares the changes in different files. */
  overview: boolean;
  /** The judge writes its verdict before its reasons. Only to measure what the order is worth. */
  verdictFirst: boolean;
  /** Explain the change to its reviewer, when the configuration wants that too. */
  walkthrough: boolean;
  /** Model role that makes the first pass. */
  discovery: "generator" | "direct-reviewer";
}

export const FULL_PIPELINE: Features = {
  context: true,
  verification: true,
  judge: true,
  directReview: true,
  overview: true,
  verdictFirst: false,
  walkthrough: true,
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
  /** What an earlier review of this pull request finished. Only the rest and what changed since then is reviewed. */
  resume?: Resume | null;
  /** Findings that already have a comment, at the lines where their code is now. */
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

export interface PipelineResult {
  status: Extract<ReviewStatus, "complete" | "partial" | "failed">;
  statusReasons: string[];
  publish: ApprovedFinding[];
  overflow: ApprovedFinding[];
  /** Serious findings that the judges could not settle, for a person to decide. */
  questions: ApprovedFinding[];
  fixed: FixedFinding[];
  /** What the replies came to. */
  answers: Answer[];
  /** Tests that could show published findings. */
  tests: Plan["tests"];
  /**
   * Writes the walkthrough with what the review left of the budget. Call it after the findings are published, so
   * that they do not wait for it. Null when the change explains itself, or when there was no money or time left.
   */
  explain: () => Promise<Walkthrough | null>;
  records: FindingRecord[];
  coverage: Coverage;
  progress: Progress;
  readonly budget: BudgetController["state"];
  files: Map<string, FileDiff>;
}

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
  const gateway = new ModelGateway(
    input.provider,
    budget,
    new PriceTable(config.models.pricing),
    telemetry,
    signal,
    input.retryBackoffMs,
  );
  const store = new EvidenceStore(
    repo,
    { head: snapshot.headSha, base: snapshot.mergeBaseSha },
    config.security["redact-secrets"],
  );

  // --- What changed -------------------------------------------------------
  const allFiles = await telemetry.span("diff.parse", async () =>
    parseDiff(await repo.diff(snapshot.mergeBaseSha, snapshot.headSha)),
  );
  const coverage: Coverage = {
    filesChanged: allFiles.length,
    filesExcluded: 0,
    filesEligible: 0,
    filesReviewed: 0,
    unitsEligible: 0,
    unitsReviewed: 0,
    unitsReadTwice: 0,
    unitsUnchangedSinceLastReview: 0,
    linterResultsLeft: 0,
    skipped: [],
  };
  const files = await eligibleFiles(allFiles, input, coverage, partial);
  const { units, carried, untouched } = await telemetry.span("changes.classify", () =>
    classify(files, input, coverage),
  );
  const unitsById = new Map(units.map((u) => [u.id, u]));
  const filesByPath = new Map(files.map((f) => [f.newPath, f]));
  const retriever = new Retriever(repo, store, config.context, {
    near: files.map((f) => f.newPath),
    excluded: excludes(config),
  });
  const renderer = new EvidenceRenderer(store, files);

  // --- Evidence -----------------------------------------------------------
  const bundles = new Map<string, EvidenceBundle>();
  /** Units that the next review has to look at again. */
  const unfinished = new Set<string>();
  await telemetry.span("context.retrieve", async () => {
    await pool(units, 8, async (unit) => {
      if (signal.aborted) return;
      const bundle = await retriever.retrieve(unit, features.context);
      if (bundle.change.length === 0) {
        // Nothing can be shown to a model, so nobody will have read it.
        partial.add("some changes could not be read");
        unfinished.add(unit.id);
      } else if (bundle.truncated) {
        partial.add("some changes were too long to show in full");
        unfinished.add(unit.id);
      }
      bundles.set(unit.id, bundle);
    });
  });
  for (const u of units) if (!bundles.has(u.id)) unfinished.add(u.id);
  if (bundles.size < units.length) partial.add("the review ran out of time or was cancelled");
  const shown = new Map<string, Set<string>>(
    units.map((u) => [u.id, new Set((bundles.get(u.id)?.change ?? []).map((e) => e.id))]),
  );

  // --- Hypotheses ---------------------------------------------------------
  const candidates: Candidate[] = [];
  const collect = (found: Omit<Candidate, "id">[]) => {
    for (const f of found) candidates.push({ ...f, id: `F-${String(candidates.length + 1).padStart(3, "0")}` });
  };
  const fromRules = async () => {
    if (!features.verification) return;
    await telemetry.span("static.analyse", async () => {
      for (const unit of units) {
        const bundle = bundles.get(unit.id);
        if (bundle) collect(analyseUnit(unit, bundle));
      }
      if (config.verification["type-analysis"])
        collect(await analyseTypes(units, bundles, repo, snapshot.headSha, telemetry, signal));
      const linters = linterFindings(input.linters ?? [], units, bundles);
      collect(linters.found);
      coverage.linterResultsLeft = linters.left;
    });
  };
  const fromModels: Omit<Candidate, "id">[] = [];
  // The compiler and the models do not need each other. Findings are numbered in a fixed order all the same.
  const [discovery] = await Promise.all([
    telemetry.span("llm.generate", () =>
      discover({
        input,
        features,
        units,
        bundles,
        shown,
        gateway,
        renderer,
        partial,
        collect: (found) => fromModels.push(...found),
      }),
    ),
    fromRules(),
  ]);
  collect(fromModels);
  // Nobody has seen all of a unit that was cut off.
  for (const id of unfinished) discovery.reviewed.delete(id);
  for (const id of discovery.unfinished) unfinished.add(id);
  for (const u of units) if (!discovery.reviewed.has(u.id)) unfinished.add(u.id);
  coverage.unitsReviewed = discovery.reviewed.size;
  coverage.unitsReadTwice = discovery.readTwice.size;
  const eligibleByPath = Map.groupBy(units, (u) => u.path);
  for (const [path, own] of Map.groupBy([...units, ...carried], (u) => u.path)) {
    // A file counts as read when somebody read it, not when there was nothing to ask about it.
    if (!own.every((u) => u.categories.length === 0)) continue;
    coverage.filesEligible--;
    coverage.skipped.push({ path, ...onlyProse(path, config.rules) });
  }
  const prose = new Set(coverage.skipped.map((s) => s.path));
  coverage.filesReviewed = files.filter(
    (f) => !prose.has(f.newPath) && (eligibleByPath.get(f.newPath) ?? []).every((u) => discovery.reviewed.has(u.id)),
  ).length;
  telemetry.count("review_findings_discovered_total", candidates.length);

  const record = (
    c: Candidate & Partial<VerifiedCandidate & JudgedFinding & ApprovedFinding>,
    outcome: Outcome,
    gate: string,
    reason: string,
  ) => {
    records.push(toRecord(c, outcome, gate, reason, store));
    if (outcome !== "published" && outcome !== "asked" && outcome !== "overflow")
      telemetry.log("debug", "finding dropped", { id: c.id, outcome, gate });
  };

  // --- Structural verification --------------------------------------------
  const verified: VerifiedCandidate[] = [];
  await telemetry.span("evidence.verify", async () => {
    for (const c of candidates) {
      const result = await verifyStructure(c, {
        store,
        retriever,
        units: unitsById,
        files: filesByPath,
        config,
        shown,
      });
      if (result.ok) verified.push(result.finding);
      else if (!features.verification) verified.push(unverified(c, unitsById));
      else {
        record(c, "rejected", result.gate, result.reason);
        telemetry.count(
          result.gate === "anchor"
            ? "review_anchor_validation_failures_total"
            : "review_evidence_validation_failures_total",
        );
      }
    }
  });

  const known = input.known ?? [];
  // Only as long as nothing that the unit uses has changed. After that, the old answer may be wrong.
  const rejected: Rejected[] = (input.resume?.rejected ?? []).filter((r) => untouched.has(r.unit));
  const fresh = verified.filter((v) => {
    if (known.some((k) => covers(k, v))) {
      record(v, "duplicate", "already-reported", "an earlier review already commented on this");
      return false;
    }
    if (
      !v.deterministicProof &&
      wasRejected(rejected, unitsById.get(v.unitId)!.key, fingerprintOf(v), rejectedText(v), isSerious(v))
    ) {
      record(
        v,
        "rejected",
        "rejected-before",
        "an earlier review turned this down, and the code has not changed since",
      );
      return false;
    }
    return true;
  });

  // --- Independent judgement ----------------------------------------------
  fresh.sort((a, b) => b.priority - a.priority);
  const clusters = cluster(fresh, issueOf);
  const accepted: JudgedFinding[] = [];
  const judged: VerifiedCandidate[][] = [];
  for (const group of clusters) {
    // A static rule's own proof settles the whole group.
    const proven = features.judge ? group.find((c) => c.deterministicProof) : group[0];
    if (!proven) {
      judged.push(group);
      continue;
    }
    accepted.push(provenFinding(proven));
    for (const c of group)
      if (c !== proven) record(c, "duplicate", "cluster", "describes the same root cause as another finding");
  }
  /** What is known about the place, in words too different to be sure that it is the same defect. */
  const related = (c: VerifiedCandidate): JudgeCase["related"] => [
    ...known
      .filter((k) => sameSpot(k, issueOf(c)) || k.fingerprint === fingerprintOf(c) || sameIssue(k, issueOf(c)))
      .map((k) => ({ id: `K-${k.commentId}`, text: k.text.slice(0, 600), severity: k.severity })),
    ...accepted
      .filter((a) => a.deterministicProof && sameSpot(issueOf(a), issueOf(c)))
      .map((a) => ({ id: a.id, text: `${a.title}. ${a.claim}`, severity: a.severity })),
  ];
  const doubtful: ApprovedFinding[] = [];
  /** True when a person gets to decide. The finding is recorded then, once its comment is certain. */
  const ask = (f: JudgedFinding, doubt: string): boolean => {
    const question = asQuestion(f, doubt);
    if (question) doubtful.push(question);
    return question !== null;
  };
  await telemetry.span("llm.judge", async () => {
    const judging: JudgeContext = {
      gateway,
      budget,
      store,
      retriever,
      renderer,
      config,
      rulesText: input.rulesText,
      cacheSystem: judged.length >= 3,
      verdictFirst: features.verdictFirst,
    };
    let waiting = judged;
    // If the first wording of an issue fails, one other gets a chance.
    for (let turn = 0; turn < 2 && waiting.length > 0; turn++) {
      const next: VerifiedCandidate[][] = [];
      const groupOf = new Map(waiting.map((group) => [group[turn]!.id, group]));
      const cases = waiting.map((group): JudgeCase => ({
        candidate: group[turn]!,
        bundle: bundles.get(group[turn]!.unitId)!,
        related: related(group[turn]!),
      }));
      await pool(batches(cases), config.budget["max-concurrency"], async (batch) => {
        for (const [i, result] of (await adjudicate(batch, judging)).entries()) {
          const c = batch[i]!.candidate;
          const others = groupOf.get(c.id)!.slice(turn + 1);
          const settle = (reason: string, outcome: Outcome = "duplicate") =>
            others.forEach((o) => record(o, outcome, "cluster", reason));
          if (result.outcome === "accepted") {
            accepted.push(result.finding);
            settle("describes the same root cause as another finding");
          } else if (result.outcome === "interrupted") {
            // No judgement, no comment.
            const why = interruption(result.error, signal);
            partial.add(`some findings could not be judged: ${why}`);
            unfinished.add(c.unitId);
            for (const x of [c, ...others]) record(x, "abstained", "judge-unavailable", why);
          } else if (result.outcome === "duplicate") {
            record(c, "duplicate", result.gate, result.reason);
            settle(result.reason);
          } else {
            if (result.gate === "second-judge" || result.gate === "second-look")
              telemetry.count("review_judge_disagreements_total");
            if (result.gate === "second-judge" && result.finding?.judgements === 1) {
              partial.add("some critical findings could not get a required second opinion");
              unfinished.add(c.unitId);
            }
            if (!result.finding) {
              partial.add("some findings could not be judged: the judge left them out");
              unfinished.add(c.unitId);
            }
            if (result.onceOnly) telemetry.count("review_serious_findings_judged_once_total");
            // What is remembered is not looked at again, so one judge's word is not enough for something serious.
            else if (result.outcome === "rejected")
              rejected.push({ unit: unitsById.get(c.unitId)!.key, fp: fingerprintOf(c), text: rejectedText(c) });
            if (result.unsettled && ask(result.unsettled, result.reason)) {
              settle("describes the same root cause as another finding");
              continue;
            }
            record(result.finding ?? c, result.outcome, result.gate, result.reason);
            if (others.length === 0) continue;
            if (turn === 0) next.push(groupOf.get(c.id)!);
            else settle("two versions of this finding were already turned down", "rejected");
          }
        }
      });
      // In a fixed order, whichever batch was finished first.
      waiting = judged.filter((group) => next.includes(group));
    }
  });

  // --- Earlier findings ---------------------------------------------------
  const rechecks: Rechecks = { fixed: [], answers: [] };
  const replies = input.arguments ?? new Map<number, Argument>();
  const again = (input.open ?? []).filter((f) => config.review["resolve-fixed"] || replies.has(f.commentId));
  // The number of checks is limited, and somebody is waiting for an answer to these.
  again.sort((a, b) => Number(replies.has(b.commentId)) - Number(replies.has(a.commentId)));
  if (again.length > 0) {
    try {
      await telemetry.span("findings.revalidate", () =>
        recheck(
          again,
          { repo, headSha: snapshot.headSha, gateway, config, excluded: excludes(config), arguments: replies },
          rechecks,
        ),
      );
    } catch (error) {
      // They stay open, which is what the comment already says.
      telemetry.log("info", "earlier findings were not checked again", { reason: interruption(error, signal) });
    }
  }

  // --- Policy, ranking and limits -----------------------------------------
  let approved: ApprovedFinding[] = [];
  const position = new Map(fresh.map((f, i) => [f.id, i]));
  accepted.sort((a, b) => position.get(a.id)! - position.get(b.id)!);
  const taken = new Set(known.map((k) => k.fingerprint));
  await telemetry.span("policy.evaluate", async () => {
    for (const f of accepted) {
      const result = applyPolicy(f, config);
      if (!result.ok) {
        // The judge believed it, and only a limit or an open assumption stands in the way.
        if (f.verdict.verdict === "accept" && f.judgements > 0 && ask(f, result.reason)) continue;
        record({ ...f, quality: result.quality }, "suppressed", result.gate, result.reason);
      } else if (features.verification && !anchorIsValid(f.anchor, filesByPath.get(f.anchor.path)))
        record(f, "suppressed", "anchor", "the position is outside the diff");
      else if (features.verification && !result.finding.verdict.supporting_evidence_ids.some((id) => store.get(id)))
        record(f, "suppressed", "evidence", "there is no evidence to show");
      else {
        // A second defect on the same line would have the fingerprint of the first, and count as already posted.
        let { fingerprint } = result.finding;
        while (taken.has(fingerprint)) fingerprint = nextFingerprint(fingerprint, f.claim);
        taken.add(fingerprint);
        approved.push({ ...result.finding, fingerprint });
      }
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
  const questions: ApprovedFinding[] = [];
  // Checked one by one before they are grouped, so that a bad one at the head does not take the others with it.
  const askable = doubtful.sort(byImportance).filter((f) => {
    // A verified comment that sounds more harmless does not answer the question.
    const twin = approved.some(
      (a) => SEVERITY_RANK[a.finalSeverity] >= SEVERITY_RANK[f.finalSeverity] && sameIssue(issueOf(a), issueOf(f)),
    );
    const valid = anchorIsValid(f.anchor, filesByPath.get(f.anchor.path));
    if (twin) record(f, "duplicate", "final", "a verified comment already says this");
    else if (!valid) record(f, "suppressed", "anchor", "the position is outside the diff");
    return valid && !twin;
  });
  for (const [f, ...rest] of cluster(askable, issueOf)) {
    for (const d of rest) record(d, "duplicate", "final", "describes the same root cause as another finding");
    let { fingerprint } = f!;
    while (taken.has(fingerprint)) fingerprint = nextFingerprint(fingerprint, f!.claim);
    taken.add(fingerprint);
    const question = { ...f!, fingerprint };
    if (questions.length < config.publication["max-unconfirmed"]) questions.push(question);
    else overflow.push(question);
  }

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
  for (const f of questions) record(f, "asked", "unconfirmed", f.doubt!);
  for (const f of overflow) record(f, "overflow", "limit", "over the comment limit");

  for (const outcome of ["rejected", "abstained", "duplicate", "published", "asked"] as const) {
    const name = outcome === "duplicate" ? "review_duplicate_findings_total" : `review_findings_${outcome}_total`;
    telemetry.count(name, records.filter((r) => r.outcome === outcome).length);
  }
  if (budget.state.refusedRequests > 0) telemetry.count("review_budget_exhausted_total");

  const nothingWorked = discovery.planned > 0 && discovery.succeeded === 0;

  // --- Walkthrough --------------------------------------------------------
  const everything = [...units, ...carried];
  const wanted =
    features.walkthrough &&
    !nothingWorked &&
    (config.publication.walkthrough === "always" ||
      (config.publication.walkthrough === "auto" && needsExplaining(everything)));
  const explain = async (): Promise<Walkthrough | null> => {
    if (!wanted) return null;
    try {
      return await telemetry.span("walkthrough.write", async () => {
        // It describes the whole pull request, also the part that an earlier review finished.
        await pool(carried, 8, async (unit) => {
          if (!signal.aborted) bundles.set(unit.id, await retriever.retrieve(unit, false));
        });
        const walkthrough = await writeWalkthrough(everything, bundles, {
          gateway,
          renderer,
          config,
          pullRequest: input.pullRequest,
        });
        if (!walkthrough) telemetry.log("info", "the change was left without a walkthrough");
        return walkthrough;
      });
    } catch (error) {
      // The findings are already out, and their summary must follow whatever went wrong here.
      const expected = signal.aborted || error instanceof BudgetExhausted || error instanceof ModelUnavailable;
      telemetry.log(expected ? "info" : "warn", "no walkthrough was written", {
        reason: expected ? interruption(error, signal) : "unexpected error",
      });
      return null;
    }
  };
  const { refusedRequests } = budget.state;

  return {
    status: nothingWorked ? "failed" : partial.size > 0 ? "partial" : "complete",
    statusReasons: [...partial],
    publish,
    overflow,
    questions,
    ...rechecks,
    tests,
    explain,
    records,
    coverage,
    progress: {
      carried: carried.map((u) => u.key),
      finished: new Map(units.filter((u) => !unfinished.has(u.id)).map((u) => [u.id, u.key])),
      open: unfinished.size,
      rejected,
    },
    // Explaining comes later and costs money too. When it is refused, the review itself still had enough.
    get budget() {
      return { ...budget.state, refusedRequests };
    },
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
  ...exactly(f),
});

/** Everything that passed every gate, with or without a comment of its own. Questions are not part of it. */
export const verifiedOf = ({ publish, overflow }: Pick<PipelineResult, "publish" | "overflow">): ApprovedFinding[] =>
  [...publish, ...overflow].filter((f) => f.doubt === undefined);

/**
 * Whether an existing comment already says what this finding says. A comment that somebody closed, or a milder one,
 * must not swallow something serious because it is about the same lines. In that case the judge compares the two.
 */
function covers(k: KnownFinding, v: VerifiedCandidate): boolean {
  // A static rule says the same thing every time. When it says more than before, a closed comment does not cover that.
  if (v.origin !== "llm" && k.fingerprint === fingerprintOf(v))
    return !(k.closed || k.resolved) || !isSerious(v) || k.text === issueOf(v).text;
  if (!sameIssue(k, issueOf(v))) return false;
  const milder = k.severity !== undefined && SEVERITY_RANK[k.severity] < SEVERITY_RANK[v.severity];
  if (!isSerious(v) || !(milder || k.closed || k.resolved)) return true;
  return v.origin === "llm" && similarity(k.text, issueOf(v).text) >= SAME_WORDS;
}
const SAME_WORDS = 0.5;

/** Only for ablation runs: keeps a finding that failed verification so that its cost in precision can be measured. */
function unverified(c: Candidate, units: Map<string, ChangeUnit>): VerifiedCandidate {
  const unit = units.get(c.unitId)!;
  return {
    ...c,
    anchor: { path: unit.path, line: 0, side: "RIGHT", text: c.anchorQuote },
    symbol: unit.symbol,
    priority: 0,
  };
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
    // What the judge cited is what the comment shows, and it may have found more than the reviewer.
    evidence: [
      ...new Set([
        ...c.evidenceIds,
        ...(c.verdict?.supporting_evidence_ids ?? []),
        ...(c.verdict?.contradicting_evidence_ids ?? []),
      ]),
    ]
      .map((id) => store.get(id))
      .filter((e) => e !== undefined)
      .map((e) => ({
        id: e.id,
        path: e.path,
        revision: e.revision,
        lines: `${e.startLine}-${e.endLine}`,
        hash: e.contentHash,
      })),
    verdict: c.verdict
      ? { ...(verdict as FindingRecord["verdict"] & object), decision_reason: redactSecrets(c.verdict.decision_reason) }
      : null,
    evidenceLevel: c.evidenceLevel ?? (c.anchor ? "E1" : "E0"),
    quality: c.quality ?? null,
    fingerprint: c.fingerprint ?? null,
  };
}
