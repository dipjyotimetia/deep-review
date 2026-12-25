import type { Config } from "../config/schema.ts";
import {
  isSerious,
  SEVERITY_RANK,
  type ApprovedFinding,
  type JudgedFinding,
  type VerifiedCandidate,
} from "../contracts.ts";
import { fingerprint } from "../ranking/dedupe.ts";
import { qualityScore } from "../ranking/rank.ts";

export const fingerprintOf = (f: VerifiedCandidate): string =>
  fingerprint({
    origin: f.origin,
    category: f.category,
    path: f.anchor.path,
    symbol: f.symbol,
    anchorText: f.anchor.text,
  });

export type PolicyResult =
  { ok: true; finding: ApprovedFinding } | { ok: false; gate: string; reason: string; quality: number };

/** Mandatory gates first. The weighted score cannot make up for one that failed. */
export function applyPolicy(f: JudgedFinding, config: Config): PolicyResult {
  const v = f.verdict;
  const quality = qualityScore(f);
  const { verification, ranking } = config;
  const fail = (gate: string, reason: string): PolicyResult => ({ ok: false, gate, reason, quality });

  if (v.verdict !== "accept") return fail("judge", "the finding was not accepted");
  if (f.evidenceLevel !== "E4" && f.judgements === 0 && verification["require-independent-judge"]) {
    return fail("judge", "no independent judgement");
  }
  if (v.supporting_evidence_ids.length === 0) return fail("evidence", "there is no evidence to show");
  if (v.contradicting_evidence_ids.length > 0) return fail("contradiction", "the judge found contradicting evidence");
  if (verification["reject-unresolved-assumptions"] && v.unresolved_assumptions.length > 0) {
    return fail("assumptions", "the claim rests on assumptions that were not confirmed");
  }
  if (
    verification["require-regression-relevance"] &&
    (v.present_in_base === "unchanged" || v.present_in_base === "unknown")
  ) {
    return fail(
      "regression",
      v.present_in_base === "unknown" ? "unclear whether the change introduces it" : "the base revision already has it",
    );
  }
  if (f.evidenceLevel !== "E3" && f.evidenceLevel !== "E4")
    return fail("evidence-level", `evidence level ${f.evidenceLevel} is not enough to publish`);
  if (v.evidence_sufficiency < ranking["min-evidence-score"])
    return fail("score", "evidence score is below the minimum");
  if (v.technical_correctness < ranking["min-correctness-score"])
    return fail("score", "correctness score is below the minimum");
  if (v.regression_relevance < ranking["min-regression-score"])
    return fail("score", "regression score is below the minimum");
  if (quality < ranking["min-quality-score"]) return fail("score", "quality score is below the minimum");

  return {
    ok: true,
    finding: {
      ...f,
      finalSeverity: v.verified_severity,
      quality,
      fingerprint: fingerprintOf(f),
    },
  };
}

/** See `Issue.exact`. */
export const exactly = (f: ApprovedFinding | VerifiedCandidate): { exact?: string } =>
  f.origin === "generic/credential" ? { exact: fingerprintOf(f) } : {};

/**
 * Turns a finding that failed a gate into a question for a person, when it is serious and the gate only expressed
 * doubt. Null when the change did not cause it, or when it is not worth an interruption.
 */
export function asQuestion(f: JudgedFinding, doubt: string): ApprovedFinding | null {
  const { verdict, verified_severity } = f.verdict;
  // Whoever could not tell whether it is true cannot tell either that it is harmless.
  const severity =
    verdict === "accept" || SEVERITY_RANK[verified_severity] >= SEVERITY_RANK[f.severity]
      ? verified_severity
      : f.severity;
  if (!isSerious({ category: f.category, severity })) return null;
  if (verdict !== "reject" && f.verdict.present_in_base === "unchanged") return null;
  const shown = f.verdict.supporting_evidence_ids;
  return {
    ...f,
    verdict: { ...f.verdict, supporting_evidence_ids: shown.length > 0 ? shown : f.evidenceIds },
    finalSeverity: severity,
    quality: qualityScore(f),
    fingerprint: fingerprintOf(f),
    doubt,
  };
}

export const byImportance = (a: ApprovedFinding, b: ApprovedFinding): number =>
  SEVERITY_RANK[b.finalSeverity] - SEVERITY_RANK[a.finalSeverity] ||
  b.quality - a.quality ||
  a.anchor.path.localeCompare(b.anchor.path) ||
  a.anchor.line - b.anchor.line;

/** Keeps the order it is given. What does not fit is counted in the summary, not dropped silently. */
export function applyLimits(
  findings: ApprovedFinding[],
  config: Config,
): { publish: ApprovedFinding[]; overflow: ApprovedFinding[] } {
  const publish: ApprovedFinding[] = [];
  const overflow: ApprovedFinding[] = [];
  const perFile = new Map<string, number>();
  for (const f of findings) {
    const inFile = perFile.get(f.anchor.path) ?? 0;
    const fits =
      publish.length < config.review["max-inline-comments"] && inFile < config.review["max-comments-per-file"];
    if (fits || (f.finalSeverity === "critical" && config.review["critical-ignores-limits"])) {
      publish.push(f);
      perFile.set(f.anchor.path, inFile + 1);
    } else overflow.push(f);
  }
  return { publish, overflow };
}
