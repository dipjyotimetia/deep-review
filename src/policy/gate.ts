import type { Config } from "../config/schema.ts";
import { SEVERITY_RANK, type ReviewStatus, type Severity } from "../contracts.ts";

/** Whether this pull request may be merged as far as the review can tell, and what speaks against it. */
export interface Gate {
  passed: boolean;
  reasons: string[];
}

export interface OpenFinding {
  severity?: Severity | undefined;
  unconfirmed?: boolean | undefined;
}

const COUNTED = ["critical", "high"] as const;

/**
 * Fails closed. A review that did not happen, or not in full, says nothing about the code, so it must not look like a
 * clean one. An unconfirmed finding counts as well: nobody has shown that it is wrong.
 */
export function gateOf(config: Config["gate"], status: ReviewStatus, open: OpenFinding[]): Gate {
  const reasons: string[] = [];
  if (config["require-complete"] && status !== "complete")
    reasons.push(
      status === "partial"
        ? "part of this change was not reviewed"
        : "the current state of this change was not reviewed",
    );
  const least = config["fail-on"];
  if (least !== "off") {
    // A comment that does not say how bad it is came from an old version. Nobody should guess that it is harmless.
    const severityOf = (f: OpenFinding): Severity => f.severity ?? least;
    for (const severity of COUNTED.filter((s) => SEVERITY_RANK[s] >= SEVERITY_RANK[least])) {
      const found = open.filter((f) => severityOf(f) === severity);
      if (found.length === 0) continue;
      const unconfirmed = found.filter((f) => f.unconfirmed).length;
      reasons.push(
        `${found.length} ${severity} finding${found.length === 1 ? " is" : "s are"} open${unconfirmed > 0 ? `, ${unconfirmed} of them unconfirmed` : ""}`,
      );
    }
  }
  return { passed: reasons.length === 0, reasons };
}

/** For a review that was not needed: a draft, a closed pull request, or a commit that a newer one has replaced. */
export const NOTHING_TO_GATE: Gate = { passed: true, reasons: [] };
