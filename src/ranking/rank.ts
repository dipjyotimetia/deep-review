import type { JudgedFinding, Severity } from "../contracts.ts";

/** Low is set so that even perfect scores (84) stay under the default minimum of 85. */
const IMPACT: Record<Severity, number> = { critical: 100, high: 85, medium: 65, low: 20 };

/** Q = 0.30 E + 0.25 C + 0.20 I + 0.15 R + 0.10 A */
export function qualityScore(f: JudgedFinding): number {
  const v = f.verdict;
  const q =
    0.3 * v.evidence_sufficiency +
    0.25 * v.technical_correctness +
    0.2 * IMPACT[v.verified_severity] +
    0.15 * v.regression_relevance +
    0.1 * v.actionability;
  return Math.round(q * 10) / 10;
}
