import type { SkippedFile } from "../orchestrator/coverage.ts";
import { SEVERITIES, SEVERITY_RANK, type ApprovedFinding } from "../contracts.ts";
import type { EvidenceStoreView, ReviewReport } from "../telemetry/report.ts";
import { safeCode, safeInline, safeMarkdown } from "../security/text.ts";
import type { Lesson } from "./lessons.ts";
import { findingMark, summaryMark, type KnownFinding, type SummaryState } from "./metadata.ts";

const LABEL = { critical: "Critical", high: "High", medium: "Medium", low: "Low" } as const;
const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const usd = (micros: number): string => `$${(micros / 1_000_000).toFixed(4)}`;

const heading = (f: ApprovedFinding): string =>
  `**${f.doubt === undefined ? LABEL[f.finalSeverity] : `Unconfirmed, ${f.finalSeverity}`}: ${safeInline(f.title)}**`;

/** Fixed template. The model fills in prose fields, and each one is sanitised. */
export function renderFinding(f: ApprovedFinding, evidence: EvidenceStoreView, head: string): string {
  const cited = f.verdict.supporting_evidence_ids
    .map((id) => evidence(id))
    .filter((e) => e !== null)
    .slice(0, 6)
    .map((e) => `- ${safeCode(`${e.path}:${e.lines}`)}${e.revision === "base" ? " (before this change)" : ""}`);
  const how =
    f.doubt !== undefined
      ? "Unconfirmed"
      : f.evidenceLevel === "E4"
        ? "Proven by a static rule"
        : f.judgements < 2
          ? "Independently checked"
          : new Set(f.judges).size > 1
            ? "Checked by two models"
            : "Checked twice by the same model";
  return [
    heading(f),
    ...(f.doubt === undefined
      ? []
      : [
          `_The review could not settle this, because ${safeInline(f.doubt, 300)}. Please check it. If it is wrong, reply "not a bug" or say why, and it is closed._`,
        ]),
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

const MAX_LISTED = 20;
/** GitHub refuses comments of more than 65,536 characters. */
const MAX_COMMENT = 60_000;
const listed = (f: ApprovedFinding): string =>
  `- ${heading(f)} (${safeCode(`${f.anchor.path}:${f.anchor.line}`)}) ${safeInline(f.claim, 500)}`;

export interface SummaryDetails {
  /** Findings of this review that have no comment of their own. */
  unattached?: ApprovedFinding[];
  overflow?: ApprovedFinding[];
  /** Every comment that still stands, also from earlier reviews. */
  open?: KnownFinding[];
  learned?: Lesson[];
  walkthroughUrl?: string | null;
  /** Page of the pull request, for links to comments. */
  pullRequestUrl?: string;
}

export function renderSummary(
  report: ReviewReport,
  state: SummaryState | null,
  {
    unattached = [],
    overflow = [],
    open = [],
    learned = [],
    walkthroughUrl = null,
    pullRequestUrl = "",
  }: SummaryDetails = {},
): string {
  const { coverage: c, findings, gate } = report;
  const lines: string[] = [`### Deep Review: ${STATUS_TEXT[report.status]}`, ""];
  if (report.snapshot) lines.push(`For commit ${report.snapshot.headSha.slice(0, 7)}.`, "");
  if (gate && !gate.passed) lines.push(`**This check fails:** ${safeInline(gate.reasons.join("; "), 300)}.`, "");
  if (report.statusReasons.length > 0) {
    lines.push(...report.statusReasons.map((r) => `- ${safeInline(sentence(r), 300)}`), "");
  }
  if (findings) {
    const total = SEVERITIES.reduce((n, s) => n + findings.bySeverity[s], 0);
    if (total === 0)
      lines.push(
        `No new verified findings${report.status === "complete" ? "" : " in the part that was reviewed"}${open.length > 0 ? ". Earlier ones are still open, see below" : ""}.`,
        "",
      );
    else {
      lines.push(
        `| ${SEVERITIES.map((s) => LABEL[s]).join(" | ")} |`,
        "|---|---|---|---|",
        `| ${SEVERITIES.map((s) => findings.bySeverity[s]).join(" | ")} |`,
        "",
      );
    }
    if (findings.unconfirmed > 0)
      lines.push(`${findings.unconfirmed} serious finding(s) could not be settled and need a person to decide.`, "");
    lines.push(...stillOpen(open, pullRequestUrl));
    if (findings.fixed > 0) lines.push(`${findings.fixed} earlier finding(s) fixed since they were reported.`, "");
    if (findings.closedByReply > 0)
      lines.push(`${findings.closedByReply} earlier finding(s) closed after a reply.`, "");
    if (findings.overflow > 0) {
      const count = `${findings.overflow} more finding(s) went over the comment limit.`;
      if (overflow.length === 0) lines.push(count, "");
      else
        lines.push(
          `<details><summary>${count}</summary>`,
          "",
          ...overflow.slice(0, MAX_LISTED).map(listed),
          ...(overflow.length > MAX_LISTED ? [`- and ${overflow.length - MAX_LISTED} more in the report`] : []),
          "",
          "</details>",
          "",
        );
    }
  }
  if (walkthroughUrl) lines.push(`New to this change? Start with the [walkthrough](${walkthroughUrl}).`, "");
  if (unattached.length > 0) {
    lines.push("GitHub did not accept a line position for these:", "");
    lines.push(...unattached.map(listed), "");
  }
  for (const l of learned) {
    lines.push(
      `People turned down ${l.findings} similar findings in ${l.pullRequests} pull requests. The last one was: ${safeInline(l.text, 200)}`,
      "",
      `If this is meant to be so here, add a line about it to ${safeCode(".github/review-rules.md")} on the target branch, and later reviews will take it into account.`,
      "",
    );
  }
  if (c) lines.push(...unread(c.skipped));
  if (c && findings) {
    const facts = [
      `${c.filesReviewed} of ${c.filesEligible} files reviewed`,
      c.unitsReadTwice > 0 ? `${c.unitsReadTwice} section(s) also read by the strong model` : "",
      c.linterResultsLeft > 0 ? `${c.linterResultsLeft} minor result(s) of other tools not judged` : "",
      c.unitsUnchangedSinceLastReview > 0 ? `${c.unitsUnchangedSinceLastReview} unchanged section(s) not repeated` : "",
      `${findings.discovered} candidate(s), ${findings.rejected} rejected, ${findings.abstained} undecided, ${findings.duplicates} duplicate`,
      report.costMicros > 0 || report.subscriptionMicros === 0 ? `model cost ${usd(report.costMicros)}` : "",
      report.subscriptionMicros > 0 ? `plan usage worth ${usd(report.subscriptionMicros)} at API prices` : "",
      `${Math.round(report.durationMs / 1000)}s`,
    ];
    lines.push(
      `<sub>${facts.filter(Boolean).join(" · ")}. A clean result does not guarantee that there are no defects.</sub>`,
    );
  }
  if (!state) return lines.join("\n");
  const text = [...lines, "", summaryMark(state)].join("\n");
  // Without the details, the next review starts over. That costs money, but a missing summary would too.
  return text.length <= MAX_COMMENT
    ? text
    : [...lines, "", summaryMark({ ...state, done: "", rejected: [] })].join("\n");
}

/**
 * The one place that lists everything that still stands. Without it, a review of a harmless push reads "no new
 * findings" while a critical comment from last week is folded away further up.
 */
function stillOpen(open: KnownFinding[], url: string): string[] {
  if (open.length === 0) return [];
  const rank = (f: KnownFinding) => (f.severity ? SEVERITY_RANK[f.severity] : -1);
  const cell = (text: string) => text.replaceAll("|", "\\|");
  const row = (f: KnownFinding) => {
    const label = f.severity ? `${LABEL[f.severity]}${f.unconfirmed ? ", unconfirmed" : ""}` : "";
    // The title was made safe when the comment was written.
    const title = cell(f.title || safeInline(f.text));
    const link = url && f.commentId > 0 ? `[Comment](${url}#discussion_r${f.commentId})` : "";
    return `| ${label} | ${title} | ${cell(safeCode(`${f.path}:${f.line}`))} | ${link} |`;
  };
  return [
    `**Open findings (${open.length})**`,
    "",
    "| Severity | Finding | Where | |",
    "|---|---|---|---|",
    ...open
      .toSorted((a, b) => rank(b) - rank(a))
      .slice(0, MAX_LISTED)
      .map(row),
    ...(open.length > MAX_LISTED ? [`| | and ${open.length - MAX_LISTED} more | | |`] : []),
    "",
  ];
}

const BANNER = /^<!-- deep-review:banner -->[\s\S]*?<!-- \/deep-review:banner -->\n\n/;
const bannered = (text: string, body: string): string =>
  `<!-- deep-review:banner -->\n> ${text}\n<!-- /deep-review:banner -->\n\n${body.replace(BANNER, "")}`;

/** Says at the top of the old summary that it is about an older commit, so nobody merges on the strength of it. */
export const underReview = (body: string, head: string, before: string): string =>
  bannered(`A review of ${head.slice(0, 7)} has started. What follows is about ${before.slice(0, 7)}.`, body);

export const notReviewed = (body: string, head: string, before: string): string =>
  bannered(`The review of ${head.slice(0, 7)} did not finish. What follows is about ${before.slice(0, 7)}.`, body);

/** Nobody should take a clean review for a clean bill for files that it never opened. */
function unread(skipped: SkippedFile[]): string[] {
  const list = (files: SkippedFile[]) => [
    ...files.slice(0, MAX_LISTED).map((f) => `- ${safeCode(f.path)}: ${f.reason}`),
    ...(files.length > MAX_LISTED ? [`- and ${files.length - MAX_LISTED} more in the report`] : []),
  ];
  const check = skipped.filter((f) => f.check);
  const rest = skipped.filter((f) => !f.check);
  return [
    ...(check.length > 0 ? ["**Not reviewed, please look at these yourself:**", "", ...list(check), ""] : []),
    ...(rest.length > 0
      ? [
          `<details><summary>${rest.length} other changed file(s) were not reviewed</summary>`,
          "",
          ...list(rest),
          "",
          "</details>",
          "",
        ]
      : []),
  ];
}
