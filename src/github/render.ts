import { SEVERITIES, type ApprovedFinding } from "../contracts.ts";
import type { EvidenceStoreView, ReviewReport } from "../telemetry/report.ts";
import { safeCode, safeInline, safeMarkdown } from "../security/text.ts";
import { findingMark, summaryMark, type SummaryState } from "./metadata.ts";

const LABEL = { critical: "Critical", high: "High", medium: "Medium", low: "Low" } as const;
const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const usd = (micros: number): string => `$${(micros / 1_000_000).toFixed(4)}`;

/** Fixed template. The model fills in prose fields, and each one is sanitised. */
export function renderFinding(f: ApprovedFinding, evidence: EvidenceStoreView, head: string): string {
  const cited = f.verdict.supporting_evidence_ids
    .map((id) => evidence(id))
    .filter((e) => e !== null)
    .slice(0, 6)
    .map((e) => `- ${safeCode(`${e.path}:${e.lines}`)}${e.revision === "base" ? " (before this change)" : ""}`);
  const how = f.evidenceLevel === "E4" ? "Proven by a static rule" : f.judgements > 1 ? "Checked twice" : "Independently checked";
  return [
    `**${LABEL[f.finalSeverity]}: ${safeInline(f.title)}**`,
    safeMarkdown(f.claim),
    `**When it happens:** ${safeMarkdown(f.triggerCondition, 600)}`,
    `**Effect:** ${safeMarkdown(f.impact, 600)}`,
    `**Suggested fix:** ${safeMarkdown(f.remediation, 800)}`,
    `<details><summary>Evidence</summary>\n\n${cited.join("\n")}\n\n</details>`,
    `<sub>${sentence(f.category.replace("-", " "))} · ${how} · Useful? React with 👍 or 👎</sub>`,
    findingMark(f, head),
  ].join("\n\n");
}

const STATUS_TEXT = {
  complete: "Review complete",
  partial: "Review incomplete",
  skipped: "Review skipped",
  failed: "Review failed",
  stale: "Review out of date",
} as const;

/** A summary comment has a size limit. */
const MAX_LISTED = 20;
const listed = (f: ApprovedFinding): string => `- **${LABEL[f.finalSeverity]}: ${safeInline(f.title)}** (${safeCode(`${f.anchor.path}:${f.anchor.line}`)}) ${safeInline(f.claim, 500)}`;

export function renderSummary(report: ReviewReport, state: SummaryState | null, unattached: ApprovedFinding[] = [], overflow: ApprovedFinding[] = []): string {
  const { coverage: c, findings } = report;
  const lines: string[] = [`### Deep Review: ${STATUS_TEXT[report.status]}`, ""];
  if (report.statusReasons.length > 0) {
    lines.push(...report.statusReasons.map((r) => `- ${safeInline(sentence(r), 300)}`), "");
  }
  if (findings) {
    const total = SEVERITIES.reduce((n, s) => n + findings.bySeverity[s], 0);
    if (total === 0) lines.push(report.status === "complete" ? "No new verified findings." : "No new verified findings in the part that was reviewed.", "");
    else {
      lines.push(`| ${SEVERITIES.map((s) => LABEL[s]).join(" | ")} |`, "|---|---|---|---|", `| ${SEVERITIES.map((s) => findings.bySeverity[s]).join(" | ")} |`, "");
    }
    if (findings.alreadyReported > 0) lines.push(`${findings.alreadyReported} finding(s) already have a comment from an earlier review.`, "");
    if (findings.fixed > 0) lines.push(`${findings.fixed} earlier finding(s) fixed since they were reported.`, "");
    if (findings.closedByReply > 0) lines.push(`${findings.closedByReply} earlier finding(s) closed after a reply.`, "");
    if (findings.overflow > 0) {
      const count = `${findings.overflow} more verified finding(s) went over the comment limit.`;
      if (overflow.length === 0) lines.push(count, "");
      else lines.push(`<details><summary>${count}</summary>`, "", ...overflow.slice(0, MAX_LISTED).map(listed), ...(overflow.length > MAX_LISTED ? [`- and ${overflow.length - MAX_LISTED} more in the report`] : []), "", "</details>", "");
    }
  }
  if (unattached.length > 0) {
    lines.push("GitHub did not accept a line position for these:", "");
    lines.push(...unattached.map(listed), "");
  }
  if (c && findings) {
    const facts = [
      `${c.filesReviewed} of ${c.filesEligible} files reviewed`,
      c.unitsUnchangedSinceLastReview > 0 ? `${c.unitsUnchangedSinceLastReview} unchanged section(s) not repeated` : "",
      `${findings.discovered} candidate(s), ${findings.rejected} rejected, ${findings.abstained} undecided, ${findings.duplicates} duplicate`,
      report.costMicros > 0 || report.subscriptionMicros === 0 ? `model cost ${usd(report.costMicros)}` : "",
      report.subscriptionMicros > 0 ? `plan usage worth ${usd(report.subscriptionMicros)} at API prices` : "",
      `${Math.round(report.durationMs / 1000)}s`,
    ];
    lines.push(`<sub>${facts.filter(Boolean).join(" · ")}. A clean result does not guarantee that there are no defects.</sub>`);
  }
  if (state) lines.push("", summaryMark(state));
  return lines.join("\n");
}
