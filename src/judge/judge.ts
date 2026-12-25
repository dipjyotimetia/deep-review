import adversaryPrompt from "../../prompts/adversary.md" with { type: "text" };
import judgePrompt from "../../prompts/judge.md" with { type: "text" };
import { BudgetExhausted, type BudgetController } from "../budget/controller.ts";
import type { Config } from "../config/schema.ts";
import {
  CounterexampleSchema,
  isSerious,
  JudgementsSchema,
  SEVERITY_RANK,
  VerdictFirstSchema,
  type Counterexamples,
  type Evidence,
  type EvidenceLevel,
  type JudgedFinding,
  type Lookup,
  type Severity,
  type Verdict,
  type VerifiedCandidate,
} from "../contracts.ts";
import { evidenceTokens, type EvidenceStore } from "../evidence/store.ts";
import type { ModelGateway } from "../models/gateway.ts";
import { roleSettings } from "../models/provider.ts";
import type { EvidenceBundle, Retriever } from "../retrieval/retriever.ts";
import type { EvidenceRenderer } from "../reviewers/prompt.ts";

export const MAX_PACKAGE_TOKENS = 12_000;
/** With more, a judge starts to compare findings with each other instead of with the code. */
export const MAX_JUDGED_TOGETHER = 4;
/** What each further finding adds to the output limit. */
const EXTRA_OUTPUT_TOKENS = 800;
const MAX_OUTPUT_TOKENS = 32_000;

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
  /** Only for an experiment. Reviews let the judge give its reasons first. */
  verdictFirst?: boolean;
}

/** Something that was settled before, at the same line. Only a judge can tell whether it is the same defect. */
export interface Related {
  id: string;
  text: string;
  severity?: Severity | undefined;
}

export interface JudgeCase {
  candidate: VerifiedCandidate;
  bundle: EvidenceBundle;
  related: Related[];
}

export type Adjudication =
  | { outcome: "accepted"; finding: JudgedFinding }
  | {
      outcome: "rejected" | "abstained" | "duplicate";
      gate: string;
      reason: string;
      finding: JudgedFinding | null;
      /** Nobody disproved it. This is what the judge said who believed in it most. */
      unsettled?: JudgedFinding;
      /** A serious finding that one judge alone turned down, because a second look was not possible. */
      onceOnly?: boolean;
    }
  /** No judgement was possible. That says nothing about the finding. */
  | { outcome: "interrupted"; error: unknown };

type Judged = Verdict & { duplicateOf: string };

/**
 * Tries to disprove findings about the same code. The number of model calls is bounded: one challenge for each
 * serious finding, one judgement for all, one more for each round of lookups, one repeat for findings that the
 * judge left out, and one second opinion for each critical finding and for each serious one that was turned down.
 */
export async function adjudicate(cases: JudgeCase[], ctx: JudgeContext): Promise<Adjudication[]> {
  const { config } = ctx;
  const results = new Map<JudgeCase, Adjudication>();
  let evidence = judgePackage(cases, ctx);
  evidence = await withNames(evidence, cases, ctx);

  const mode = config.verification.counterexamples;
  const challenges = new Map<JudgeCase, Counterexamples>();
  await Promise.all(
    cases.map(async (c) => {
      if (mode === "off" || (mode === "high-severity" && SEVERITY_RANK[c.candidate.severity] < SEVERITY_RANK.high))
        return;
      // A missing challenge makes the review weaker, not wrong, so a failure here does not stop the judge.
      const answer = await challenge(c.candidate, evidence, ctx).catch(() => null);
      if (answer) challenges.set(c, answer);
    }),
  );
  const asked = [...challenges.values()].flatMap((x) => x.lookups);
  if (asked.length > 0) evidence = [...evidence, ...(await look(asked, evidence, ctx)).found];

  const verdicts = new Map<JudgeCase, Judged>();
  /** Everything that was looked for in vain, so that the judge stops asking for it. */
  const absent = new Map<string, Lookup>();
  let open = cases;
  for (let round = 0; ; round++) {
    const last = round >= config.verification["max-context-expansions"];
    const answer = await judgeAll(open, evidence, challenges, [...absent.values()], last, ctx);
    for (const [c, v] of answer.verdicts) verdicts.set(c, v);
    for (const [c, error] of answer.failures) results.set(c, { outcome: "interrupted", error });
    open = open.filter(
      (c) =>
        !results.has(c) && verdicts.get(c)?.verdict !== "reject" && (verdicts.get(c)?.missing_evidence.length ?? 0) > 0,
    );
    if (last || open.length === 0) break;
    const { found, missing } = await look(
      open.flatMap((c) => verdicts.get(c)!.missing_evidence),
      evidence,
      ctx,
    );
    const news = missing.filter((m) => !absent.has(`${m.kind} ${m.target}`));
    if (found.length + news.length === 0) break;
    for (const m of news) absent.set(`${m.kind} ${m.target}`, m);
    evidence = [...evidence, ...found];
  }

  // One after another, because a finding is only a duplicate of one that was accepted.
  for (const c of cases) {
    if (results.has(c)) continue;
    const verdict = verdicts.get(c);
    if (!verdict) {
      results.set(c, {
        outcome: "abstained",
        gate: "judge",
        reason: "the judge gave no verdict on this finding",
        finding: null,
      });
      continue;
    }
    // Being called the same as something harmless must not make something serious disappear.
    const covers = (severity: Severity | undefined) =>
      !isSerious(c.candidate) ||
      severity === undefined ||
      SEVERITY_RANK[severity] >= SEVERITY_RANK[c.candidate.severity];
    const twin = c.related.find((r) => r.id === verdict.duplicateOf && covers(r.severity));
    const other = cases.find((o) => {
      const result = results.get(o);
      return (
        o !== c &&
        result?.outcome === "accepted" &&
        (o.candidate.id === verdict.duplicateOf || verdicts.get(o)?.duplicateOf === c.candidate.id) &&
        covers(result.finding.verdict.verified_severity)
      );
    });
    if (twin || other) {
      const reason = twin ? "already reported, in other words" : "describes the same root cause as another finding";
      results.set(c, { outcome: "duplicate", gate: twin ? "already-reported" : "judge", reason, finding: null });
      continue;
    }
    try {
      results.set(c, await decide(c, verdict, evidence, ctx));
    } catch (error) {
      results.set(c, { outcome: "interrupted", error });
    }
  }
  return cases.map((c) => results.get(c)!);
}

/** Turns a verdict into an outcome, with a second opinion when the finding is serious enough to need one. */
async function decide(c: JudgeCase, first: Judged, evidence: Evidence[], ctx: JudgeContext): Promise<Adjudication> {
  const { config } = ctx;
  const name = (role: { provider: string; model: string }) => `${role.provider}/${role.model}`;
  const judges = [name(config.models.judge)];
  const finish = ({ duplicateOf: _, ...v }: Judged): JudgedFinding => ({
    ...c.candidate,
    verdict: v,
    judgements: judges.length,
    judges,
    evidenceLevel: evidenceLevel(v),
  });

  if (first.verdict === "abstain") {
    return {
      outcome: "abstained",
      gate: "judge",
      reason: first.decision_reason,
      finding: finish(first),
      unsettled: finish(first),
    };
  }
  if (first.verdict === "reject") {
    const no = { outcome: "rejected" as const, gate: "judge", reason: first.decision_reason, finding: finish(first) };
    if (!config.verification["second-look"] || !isSerious(c.candidate)) return no;
    // One model alone changes its mind from run to run, mostly towards "false positive".
    const second = ctx.budget.trySecondLook()
      ? await judge([c], evidence, new Map(), [], true, "second-judge", ctx).then(
          (verdicts) => verdicts.get(c),
          () => undefined,
        )
      : undefined;
    // Then a person has the second look.
    if (!second)
      return {
        ...no,
        reason: `one model turned it down and a second look was not possible. Against it: ${first.decision_reason}`,
        unsettled: finish(first),
        onceOnly: true,
      };
    judges.push(name(config.models.escalation));
    if (second.verdict !== "accept") return { ...no, finding: finish(first) };
    return {
      outcome: "abstained",
      gate: "second-look",
      reason: `the judges disagree. Against it: ${first.decision_reason}`,
      finding: finish(first),
      unsettled: finish(second),
    };
  }
  const threshold = { off: 99, critical: SEVERITY_RANK.critical, "high-and-critical": SEVERITY_RANK.high }[
    config.verification["second-judge"]
  ];
  if (SEVERITY_RANK[first.verified_severity] < threshold) return { outcome: "accepted", finding: finish(first) };
  if (!ctx.budget.tryEscalate()) {
    return {
      outcome: "abstained",
      gate: "second-judge",
      reason: "a second opinion is required and the escalation limit was reached",
      finding: finish(first),
      unsettled: finish(first),
    };
  }
  // Alone and without the challenges, so that it does not follow the path of the first judge.
  const second = (await judge([c], evidence, new Map(), [], true, "second-judge", ctx)).get(c);
  judges.push(name(config.models.escalation));
  if (second?.verdict !== "accept") {
    return {
      outcome: "abstained",
      gate: "second-judge",
      reason: `the judges disagree. Against it: ${second?.decision_reason ?? "the second one gave no verdict"}`,
      finding: finish(second ?? first),
      unsettled: finish(first),
    };
  }
  return { outcome: "accepted", finding: finish({ ...mostCautious(first, second), duplicateOf: "" }) };
}

/** What the findings cite, the changes in both revisions, and as much of the context as fits. */
function judgePackage(cases: JudgeCase[], ctx: JudgeContext): Evidence[] {
  const cited = new Set(
    cases.flatMap((c) => c.candidate.evidenceIds.map((id) => ctx.store.get(id)).filter((e) => e !== undefined)),
  );
  const changes = cases.flatMap((c) => c.bundle.change);
  // Every finding gets its most relevant context before any gets more.
  const longest = Math.max(...cases.map((c) => c.bundle.context.length));
  const context = Array.from({ length: longest }, (_, i) => cases.flatMap((c) => c.bundle.context[i] ?? [])).flat();
  const out: Evidence[] = [];
  let budget = MAX_PACKAGE_TOKENS;
  for (const e of new Set([...cited, ...changes, ...context])) {
    const cost = evidenceTokens(e);
    // Cited evidence always goes in. The rest fills the space that is left.
    if (!cited.has(e) && cost > budget) continue;
    budget -= cost;
    out.push(e);
  }
  return out;
}

/** A definition that is already shown as part of a larger item adds nothing. */
const unseen = (found: Evidence[], evidence: Evidence[]): Evidence[] =>
  found.filter(
    (f) =>
      !evidence.some(
        (e) => e.revision === f.revision && e.path === f.path && e.startLine <= f.startLine && e.endLine >= f.endLine,
      ),
  );

async function withNames(evidence: Evidence[], cases: JudgeCase[], ctx: JudgeContext): Promise<Evidence[]> {
  const names = cases.flatMap(({ candidate: c }) => [...c.symbols, ...(c.symbol ? [c.symbol.split(".").at(-1)!] : [])]);
  if (names.length === 0) return evidence;
  return [...evidence, ...unseen(await ctx.retriever.lookup(names, new Set(evidence.map((e) => e.id))), evidence)];
}

async function look(
  lookups: Lookup[],
  evidence: Evidence[],
  ctx: JudgeContext,
): Promise<{ found: Evidence[]; missing: Lookup[] }> {
  const { found, missing } = await ctx.retriever.answer(lookups, new Set(evidence.map((e) => e.id)));
  return { found: unseen(found, evidence), missing };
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
    ...(c.unknownNames?.length ? [`Names that are nowhere in this repository: ${c.unknownNames.join(", ")}`] : []),
    `Proposed fix: ${c.remediation}`,
  ]
    // One line for each field, so that its text cannot pass for the start of another finding.
    .map((line) => line.replace(/\s*[\r\n]\s*/g, " "))
    .join("\n");

async function challenge(c: VerifiedCandidate, evidence: Evidence[], ctx: JudgeContext): Promise<Counterexamples> {
  return ctx.gateway.call(
    {
      task: "counterexample",
      ...roleSettings(ctx.config.models.adversary),
      system: adversaryPrompt,
      cacheSystem: false,
      user: ctx.renderer.untrusted(`Finding:\n${ctx.store.display(describe(c))}\n\n${ctx.renderer.render(evidence)}`),
      schema: CounterexampleSchema,
    },
    "judgement",
  );
}

const judgeSystem = (rulesText: string): string =>
  rulesText
    ? `${judgePrompt}\n## Repository conventions\n\nThese come from the target branch.\n\n${rulesText}`
    : judgePrompt;

type Verdicts = Map<JudgeCase, Judged>;

interface Answer {
  verdicts: Verdicts;
  failures: Map<JudgeCase, unknown>;
}

async function judgeAll(
  cases: JudgeCase[],
  evidence: Evidence[],
  challenges: Map<JudgeCase, Counterexamples>,
  absent: Lookup[],
  last: boolean,
  ctx: JudgeContext,
): Promise<Answer> {
  const again = (some: JudgeCase[]) => judgeAll(some, evidence, challenges, absent, last, ctx);
  const both = (a: Answer, b: Answer): Answer => ({
    verdicts: new Map([...a.verdicts, ...b.verdicts]),
    failures: new Map([...a.failures, ...b.failures]),
  });
  let verdicts: Verdicts;
  try {
    verdicts = await judge(cases, evidence, challenges, absent, last, "judge", ctx);
  } catch (error) {
    if (cases.length === 1 || !(error instanceof BudgetExhausted) || error.limit !== "cost")
      return { verdicts: new Map(), failures: new Map(cases.map((c) => [c, error])) };
    // A long answer needs a large reservation. What is left can still be enough for the most important findings.
    const half = Math.ceil(cases.length / 2);
    return both(await again(cases.slice(0, half)), await again(cases.slice(half)));
  }
  // A model can leave a finding out of a long answer. Those are asked about once more.
  const forgotten = cases.filter((c) => !verdicts.has(c));
  const done = { verdicts, failures: new Map() };
  return forgotten.length === 0 || forgotten.length === cases.length ? done : both(done, await again(forgotten));
}

async function judge(
  cases: JudgeCase[],
  evidence: Evidence[],
  challenges: Map<JudgeCase, Counterexamples>,
  absent: Lookup[],
  last: boolean,
  task: "judge" | "second-judge",
  ctx: JudgeContext,
): Promise<Verdicts> {
  const settings = roleSettings(task === "judge" ? ctx.config.models.judge : ctx.config.models.escalation);
  const show = (text: string) => ctx.store.display(text).replace(/<(\/?)evidence/gi, "<$1 evidence");
  const findings = cases.map((c) => {
    const against = challenges
      .get(c)
      ?.challenges.slice(0, 6)
      .map((x) => `- ${x.argument} (${x.evidence_ids.join(", ") || "no evidence cited"})`);
    return show(
      [
        `Proposed finding ${c.candidate.id}:\n${describe(c.candidate)}`,
        against?.length ? `Challenges from another reviewer:\n${against.join("\n")}` : "",
        c.related.length
          ? `Already reported for this code:\n${c.related.map((r) => `- ${r.id}: ${r.text}`).join("\n")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    );
  });
  const reply = await ctx.gateway.call(
    {
      task,
      ...settings,
      maxOutputTokens: Math.max(
        settings.maxOutputTokens,
        Math.min(MAX_OUTPUT_TOKENS, settings.maxOutputTokens + EXTRA_OUTPUT_TOKENS * (cases.length - 1)),
      ),
      system: judgeSystem(ctx.rulesText),
      cacheSystem: ctx.cacheSystem,
      user: [
        ctx.renderer.untrusted(
          [
            ...findings,
            absent.length
              ? `Looked for and not in this repository:\n${show(absent.map((m) => `- ${m.kind}: ${m.target}`).join("\n"))}`
              : "",
            ctx.renderer.render(evidence),
          ]
            .filter(Boolean)
            .join("\n\n"),
        ),
        last ? "Nothing more can be looked up." : "",
        task === "second-judge"
          ? "Assume that the finding is wrong. Accept it only if you can follow every step from the trigger to the failure in the code yourself."
          : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
      schema: ctx.verdictFirst ? VerdictFirstSchema : JudgementsSchema,
    },
    "judgement",
  );
  const shown = new Set(evidence.map((e) => e.id));
  const out: Verdicts = new Map();
  for (const { finding_id, duplicate_of, ...verdict } of reply.judgements) {
    const c = cases.find((x) => x.candidate.id === finding_id.trim());
    if (c && !out.has(c)) out.set(c, { ...checkVerdict(verdict, shown), duplicateOf: duplicate_of.trim() });
  }
  return out;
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
    return {
      ...checked,
      verdict: "abstain",
      decision_reason: "The judge accepted the finding without citing valid evidence.",
    };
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
    verified_severity:
      SEVERITY_RANK[a.verified_severity] <= SEVERITY_RANK[b.verified_severity]
        ? a.verified_severity
        : b.verified_severity,
    contradicting_evidence_ids: unique(a.contradicting_evidence_ids, b.contradicting_evidence_ids),
    missing_evidence: [...a.missing_evidence, ...b.missing_evidence],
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
    judges: [],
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
