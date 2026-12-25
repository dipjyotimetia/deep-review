import type { BudgetController } from "../budget/controller.ts";
import type { FindingRecord, ReviewSnapshot, ReviewStatus, Severity } from "../contracts.ts";
import type { Coverage } from "../orchestrator/coverage.ts";
import type { PipelineResult } from "../orchestrator/pipeline.ts";
import type { Feedback } from "../github/metadata.ts";
import type { Gate } from "../policy/gate.ts";
import { ENGINE_VERSION } from "../version.ts";
import type { Telemetry } from "./telemetry.ts";

/** Locations only. The report never holds source code, prompts or credentials. */
export type EvidenceStoreView = (id: string) => { path: string; lines: string; revision: string } | null;

export interface ReviewReport {
  schemaVersion: 1;
  engineVersion: string;
  status: ReviewStatus;
  statusReasons: string[];
  /** Whether the action lets this pull request pass. Null for local reviews. */
  gate: Gate | null;
  snapshot: ReviewSnapshot | null;
  startedAt: string;
  durationMs: number;
  /** Billed per token. */
  costMicros: number;
  /** Used from a plan, at API list prices. Not a bill. */
  subscriptionMicros: number;
  coverage: Coverage | null;
  findings: {
    discovered: number;
    rejected: number;
    abstained: number;
    duplicates: number;
    alreadyReported: number;
    published: number;
    /** Serious findings that the judges could not settle, published as questions. */
    unconfirmed: number;
    overflow: number;
    /** Earlier findings that this review found fixed. */
    fixed: number;
    /** Earlier findings that this review closed because of a reply. */
    closedByReply: number;
    bySeverity: Record<Severity, number>;
  } | null;
  /** What people did with the comments of earlier reviews of this pull request. */
  feedback: Feedback | null;
  budget: BudgetController["state"] | null;
  models: Telemetry["models"];
  metrics: Record<string, number>;
  stages: Telemetry["spans"];
  records: FindingRecord[];
}

export function buildReport(
  status: ReviewStatus,
  reasons: string[],
  telemetry: Telemetry,
  snapshot: ReviewSnapshot | null = null,
  result: PipelineResult | null = null,
  feedback: Feedback | null = null,
  closedByReply = 0,
  gate: Gate | null = null,
): ReviewReport {
  const durationMs = Date.now() - telemetry.startedAt;
  const costMicros = (result?.budget.spentMicros ?? 0) - telemetry.subscriptionMicros;
  const count = (test: (r: FindingRecord) => boolean) => result?.records.filter(test).length ?? 0;
  const published = result?.publish.length ?? 0;
  return {
    schemaVersion: 1,
    engineVersion: ENGINE_VERSION,
    status,
    statusReasons: reasons,
    gate,
    snapshot,
    startedAt: new Date(telemetry.startedAt).toISOString(),
    durationMs,
    costMicros,
    subscriptionMicros: telemetry.subscriptionMicros,
    coverage: result?.coverage ?? null,
    findings: result && {
      discovered: result.records.length,
      rejected: count((r) => r.outcome === "rejected" || r.outcome === "suppressed"),
      abstained: count((r) => r.outcome === "abstained"),
      duplicates: count((r) => r.outcome === "duplicate" && r.gate !== "already-reported"),
      alreadyReported: count((r) => r.gate === "already-reported"),
      published,
      unconfirmed: result.questions.length,
      overflow: result.overflow.length,
      fixed: result.fixed.length,
      closedByReply,
      bySeverity: {
        critical: result.publish.filter((f) => f.finalSeverity === "critical").length,
        high: result.publish.filter((f) => f.finalSeverity === "high").length,
        medium: result.publish.filter((f) => f.finalSeverity === "medium").length,
        low: result.publish.filter((f) => f.finalSeverity === "low").length,
      },
    },
    feedback,
    budget: result?.budget ?? null,
    models: telemetry.models,
    metrics: {
      ...telemetry.counters,
      review_runs_total: 1,
      review_partial_total: status === "partial" ? 1 : 0,
      review_duration_seconds: durationMs / 1000,
      review_llm_cost_usd_total: costMicros / 1_000_000,
      ...(published > 0 ? { review_cost_per_published_finding: costMicros / 1_000_000 / published } : {}),
      // Totals for the pull request so far, not for this run, so they are gauges.
      ...(feedback && feedback.reported > 0
        ? {
            review_comments_reported: feedback.reported,
            review_comments_fixed: feedback.fixed,
            review_comments_resolved: feedback.resolved,
            review_comments_wont_fix: feedback.wontFix,
            review_comments_rejected: feedback.rejected,
            review_comments_withdrawn: feedback.withdrawn,
            review_comments_thumbs_up: feedback.up,
            review_comments_thumbs_down: feedback.down,
          }
        : {}),
    },
    stages: telemetry.spans,
    records: result?.records ?? [],
  };
}

export const evidenceView =
  (records: FindingRecord[]): EvidenceStoreView =>
  (id) => {
    for (const r of records) {
      const e = r.evidence.find((x) => x.id === id);
      if (e) return e;
    }
    return null;
  };
