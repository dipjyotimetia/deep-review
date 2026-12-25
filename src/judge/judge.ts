import adversaryPrompt from "../../prompts/adversary.md" with { type: "text" };
import judgePrompt from "../../prompts/judge.md" with { type: "text" };
import type { BudgetController } from "../budget/controller.ts";
import type { Config } from "../config/schema.ts";
import {
  CounterexampleSchema,
  SEVERITY_RANK,
  VerdictSchema,
  type Counterexamples,
  type Evidence,
  type EvidenceLevel,
  type JudgedFinding,
  type Verdict,
  type VerifiedCandidate,
} from "../contracts.ts";
import { estimateTokens, type EvidenceStore } from "../evidence/store.ts";
import type { ModelGateway } from "../models/gateway.ts";
import { roleSettings } from "../models/provider.ts";
import type { EvidenceBundle, Retriever } from "../retrieval/retriever.ts";
import { untrusted, type EvidenceRenderer } from "../reviewers/prompt.ts";

const MAX_PACKAGE_TOKENS = 12_000;

export interface JudgeContext {
  gateway: ModelGateway;
  budget: BudgetController;
  store: EvidenceStore;
  retriever: Retriever;
  renderer: EvidenceRenderer;
  config: Config;
  /** Project conventions from the target branch. They can show that something is intended. */
  rulesText: string;
  cacheSystem: boolean;
}

export type Adjudication =
  | { outcome: "accepted"; finding: JudgedFinding }
  | { outcome: "rejected" | "abstained"; gate: string; reason: string; finding: JudgedFinding | null };

/**
 * Tries to disprove one finding. The number of model calls is bounded: at most one challenge,
 * one judgement, one repeat with more context, and one second opinion.
 */
export async function adjudicate(candidate: VerifiedCandidate, bundle: EvidenceBundle, ctx: JudgeContext): Promise<Adjudication> {
  const { config } = ctx;
  let evidence = await judgePackage(candidate, bundle, ctx);

  let challenges: Counterexamples | null = null;
  const mode = config.verification.counterexamples;
  if (mode === "all" || (mode === "high-severity" && SEVERITY_RANK[candidate.severity] >= SEVERITY_RANK.high)) {
    // A missing challenge makes the review weaker, not wrong, so a failure here does not stop the judge.
    challenges = await challenge(candidate, evidence, ctx).catch(() => null);
    if (challenges) evidence = await extend(evidence, challenges.lookup_identifiers, ctx);
  }

  let verdict = await judge(candidate, evidence, challenges, "judge", ctx);

  if (verdict.verdict !== "reject" && verdict.missing_evidence.length > 0 && config.verification["max-context-expansions"] > 0) {
    const larger = await extend(evidence, verdict.missing_evidence, ctx);
    if (larger.length > evidence.length) {
      evidence = larger;
      verdict = await judge(candidate, evidence, challenges, "judge", ctx);
    }
  }

  let judgements = 1;
  const finish = (v: Verdict): JudgedFinding => ({
    ...candidate,
    verdict: v,
    judgements,
    evidenceLevel: evidenceLevel(v),
  });

  if (verdict.verdict !== "accept") {
    return {
      outcome: verdict.verdict === "reject" ? "rejected" : "abstained",
      gate: "judge",
      reason: verdict.decision_reason,
      finding: finish(verdict),
    };
  }

  const threshold = { off: 99, critical: SEVERITY_RANK.critical, "high-and-critical": SEVERITY_RANK.high }[config.verification["second-judge"]];
  if (SEVERITY_RANK[verdict.verified_severity] >= threshold) {
    if (!ctx.budget.tryEscalate()) {
      return { outcome: "abstained", gate: "second-judge", reason: "a second opinion is required and the escalation limit was reached", finding: finish(verdict) };
    }
    const second = await judge(candidate, evidence, challenges, "second-judge", ctx);
    judgements = 2;
    if (second.verdict !== "accept") {
      return { outcome: "abstained", gate: "second-judge", reason: `the judges disagree: ${second.decision_reason}`, finding: finish(second) };
    }
    verdict = mostCautious(verdict, second);
  }
  return { outcome: "accepted", finding: finish(verdict) };
}

/** What the finding cites, the change in both revisions, and definitions of the names it uses. */
async function judgePackage(c: VerifiedCandidate, bundle: EvidenceBundle, ctx: JudgeContext): Promise<Evidence[]> {
  const cited = c.evidenceIds.map((id) => ctx.store.get(id)).filter((e) => e !== undefined);
  const own = [...cited, ...bundle.change.filter((e) => !cited.includes(e))];
  const out: Evidence[] = [];
  let budget = MAX_PACKAGE_TOKENS;
  for (const e of [...own, ...bundle.context]) {
    const cost = estimateTokens(e.content);
    // Cited evidence always goes in. The rest fills the space that is left.
    if (!cited.includes(e) && cost > budget) continue;
    budget -= cost;
    out.push(e);
  }
  return extend(out, [...c.symbols, ...(c.symbol ? [c.symbol.split(".").at(-1)!] : [])], ctx);
}

async function extend(evidence: Evidence[], names: string[], ctx: JudgeContext): Promise<Evidence[]> {
  if (names.length === 0) return evidence;
  const found = await ctx.retriever.lookup(names, new Set(evidence.map((e) => e.id)));
  // A definition that is already shown as part of a larger item adds nothing.
  const fresh = found.filter(
    (f) => !evidence.some((e) => e.revision === f.revision && e.path === f.path && e.startLine <= f.startLine && e.endLine >= f.endLine),
  );
  return [...evidence, ...fresh];
}

/** The finding as the judge sees it: without its origin, its severity claim or any stated confidence. */
const describe = (c: VerifiedCandidate): string =>
  [
    `Category: ${c.category}`,
    `Title: ${c.title}`,
    `Claim: ${c.claim}`,
    `Trigger: ${c.triggerCondition}`,
    `Impact: ${c.impact}`,
    `Root cause: ${c.rootCause}`,
    `Anchored at: ${c.anchorEvidenceId}, line ${c.anchor.line} (${c.anchor.side === "RIGHT" ? "added" : "removed"})`,
    `Cited evidence: ${c.evidenceIds.join(", ")}`,
    `Stated assumptions: ${c.assumptions.length ? c.assumptions.join("; ") : "none"}`,
    `Proposed fix: ${c.remediation}`,
  ].join("\n");

async function challenge(c: VerifiedCandidate, evidence: Evidence[], ctx: JudgeContext): Promise<Counterexamples> {
  return ctx.gateway.call(
    {
      task: "counterexample",
      ...roleSettings(ctx.config.models.adversary),
      system: adversaryPrompt,
      cacheSystem: false,
      user: untrusted(`Finding:\n${ctx.store.display(describe(c))}\n\n${ctx.renderer.render(evidence)}`),
      schema: CounterexampleSchema,
    },
    "judgement",
  );
}

const judgeSystem = (rulesText: string): string =>
  rulesText ? `${judgePrompt}\n## Repository conventions\n\nThese come from the target branch.\n\n${rulesText}` : judgePrompt;

async function judge(
  c: VerifiedCandidate,
  evidence: Evidence[],
  challenges: Counterexamples | null,
  task: "judge" | "second-judge",
  ctx: JudgeContext,
): Promise<Verdict> {
  const role = task === "judge" ? ctx.config.models.judge : ctx.config.models.escalation;
  const arguments_ = challenges?.challenges.slice(0, 6).map((x) => `- ${x.argument} (${x.evidence_ids.join(", ") || "no evidence cited"})`);
  const verdict = await ctx.gateway.call(
    {
      task,
      ...roleSettings(role),
      system: judgeSystem(ctx.rulesText),
      cacheSystem: ctx.cacheSystem,
      user: untrusted(
        [
          `Proposed finding:\n${ctx.store.display(describe(c))}`,
          arguments_?.length ? `Challenges from another reviewer:\n${ctx.store.display(arguments_.join("\n"))}` : "",
          ctx.renderer.render(evidence),
        ]
          .filter(Boolean)
          .join("\n\n"),
      ),
      schema: VerdictSchema,
    },
    "judgement",
  );
  return checkVerdict(verdict, new Set(evidence.map((e) => e.id)));
}

const clamp = (n: number): number => Math.min(100, Math.max(0, n));

/** The judge is a model too. An acceptance that cites nothing, or cites things it was not shown, does not count. */
export function checkVerdict(v: Verdict, shown: ReadonlySet<string>): Verdict {
  const checked: Verdict = {
    ...v,
    technical_correctness: clamp(v.technical_correctness),
    evidence_sufficiency: clamp(v.evidence_sufficiency),
    regression_relevance: clamp(v.regression_relevance),
    actionability: clamp(v.actionability),
  };
  const invented = [...v.supporting_evidence_ids, ...v.contradicting_evidence_ids].some((id) => !shown.has(id));
  if (v.verdict === "accept" && (invented || v.supporting_evidence_ids.length === 0)) {
    return { ...checked, verdict: "abstain", decision_reason: "The judge accepted the finding without citing valid evidence." };
  }
  return checked;
}

/** Two acceptances give the lower of each score and the lower severity. */
function mostCautious(a: Verdict, b: Verdict): Verdict {
  const unique = (x: string[], y: string[]) => [...new Set([...x, ...y])];
  return {
    ...a,
    technical_correctness: Math.min(a.technical_correctness, b.technical_correctness),
    evidence_sufficiency: Math.min(a.evidence_sufficiency, b.evidence_sufficiency),
    regression_relevance: Math.min(a.regression_relevance, b.regression_relevance),
    actionability: Math.min(a.actionability, b.actionability),
    present_in_base: a.present_in_base === b.present_in_base ? a.present_in_base : "unknown",
    verified_severity: SEVERITY_RANK[a.verified_severity] <= SEVERITY_RANK[b.verified_severity] ? a.verified_severity : b.verified_severity,
    contradicting_evidence_ids: unique(a.contradicting_evidence_ids, b.contradicting_evidence_ids),
    missing_evidence: unique(a.missing_evidence, b.missing_evidence),
    unresolved_assumptions: unique(a.unresolved_assumptions, b.unresolved_assumptions),
  };
}

function evidenceLevel(v: Verdict): EvidenceLevel {
  if (v.supporting_evidence_ids.length === 0) return "E1";
  const complete =
    v.verdict === "accept" &&
    v.missing_evidence.length === 0 &&
    v.unresolved_assumptions.length === 0 &&
    v.contradicting_evidence_ids.length === 0;
  return complete ? "E3" : "E2";
}

/** For static rules whose match is the proof. The numbers feed the ranking, not the decision. */
export function provenFinding(c: VerifiedCandidate): JudgedFinding {
  return {
    ...c,
    judgements: 0,
    evidenceLevel: "E4",
    verdict: {
      verdict: "accept",
      technical_correctness: 100,
      evidence_sufficiency: 100,
      regression_relevance: 100,
      actionability: 100,
      present_in_base: "no",
      verified_severity: c.severity,
      supporting_evidence_ids: c.evidenceIds,
      contradicting_evidence_ids: [],
      missing_evidence: [],
      unresolved_assumptions: [],
      decision_reason: `Matched the deterministic rule ${c.origin}.`,
    },
  };
}
