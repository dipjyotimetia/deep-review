import { decoded } from "../security/text.ts";
import type { ReviewReport } from "./report.ts";

const TIMEOUT_MS = 10_000;

type Value = { stringValue: string } | { intValue: string } | { doubleValue: number };
const value = (v: string | number): Value =>
  typeof v === "string" ? { stringValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
const attributes = (from: Record<string, string | number | null | undefined>) =>
  Object.entries(from).flatMap(([key, v]) => (v === null || v === undefined ? [] : [{ key, value: value(v) }]));

const nanos = (ms: number): string => `${BigInt(Math.round(ms)) * 1_000_000n}`;
const id = (bytes: number): string => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");

export interface OtlpTarget {
  traces: string;
  metrics: string;
  headers: Record<string, string>;
  service: string;
}

/** The standard OpenTelemetry variables. They come from the workflow, never from a file in the repository. */
export function otlpTarget(env: Record<string, string | undefined>): OtlpTarget | null {
  const base = env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.replace(/\/+$/, "");
  const traces = env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] || (base && `${base}/v1/traces`);
  const metrics = env["OTEL_EXPORTER_OTLP_METRICS_ENDPOINT"] || (base && `${base}/v1/metrics`);
  if (!traces || !metrics) return null;
  const headers: Record<string, string> = {};
  for (const pair of (env["OTEL_EXPORTER_OTLP_HEADERS"] ?? "").split(",")) {
    const at = pair.indexOf("=");
    if (at > 0) headers[pair.slice(0, at).trim()] = decoded(pair.slice(at + 1).trim());
  }
  return { traces, metrics, headers, service: env["OTEL_SERVICE_NAME"] || "deep-review" };
}

/** Timings, counts and the pull request number. No titles, paths, prompts or source code. */
export function otlpPayloads(report: ReviewReport, service: string): { traces: object; metrics: object } {
  const start = Date.parse(report.startedAt);
  const end = start + report.durationMs;
  const resource = { attributes: attributes({ "service.name": service, "service.version": report.engineVersion }) };
  const scope = { name: "deep-review", version: report.engineVersion };
  const about = {
    "review.status": report.status,
    "review.repository": report.snapshot?.repository,
    "review.pull_request": report.snapshot?.pullRequest,
  };

  const traceId = id(16);
  const root = id(8);
  const span = (name: string, spanId: string, from: number, to: number, ok: boolean, more: object) => ({
    traceId,
    spanId,
    name,
    kind: 1,
    startTimeUnixNano: nanos(from),
    endTimeUnixNano: nanos(to),
    status: { code: ok ? 1 : 2 },
    ...more,
  });
  const run = report.stages.find((s) => s.name === "review.run");
  const runId = id(8);
  const spans = [
    span("review", root, start, end, report.status !== "failed", {
      attributes: attributes({ ...about, "review.cost_usd": report.costMicros / 1e6 }),
    }),
    ...report.stages.map((s) => {
      const inside =
        run !== undefined &&
        s !== run &&
        s.startMs >= run.startMs &&
        s.startMs + s.durationMs <= run.startMs + run.durationMs;
      return span(s.name, s === run ? runId : id(8), start + s.startMs, start + s.startMs + s.durationMs, s.ok, {
        parentSpanId: inside ? runId : root,
      });
    }),
  ];

  const point = (v: number) => ({
    asDouble: v,
    startTimeUnixNano: nanos(start),
    timeUnixNano: nanos(end),
    attributes: attributes({ "review.status": report.status, "review.repository": report.snapshot?.repository }),
  });
  const metrics = Object.entries(report.metrics).map(([name, v]) =>
    // Every run is a new process, so its counts are deltas.
    name.endsWith("_total")
      ? { name, sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [point(v)] } }
      : { name, gauge: { dataPoints: [point(v)] } },
  );
  return {
    traces: { resourceSpans: [{ resource, scopeSpans: [{ scope, spans }] }] },
    metrics: { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics }] }] },
  };
}

/** Returns what went wrong, if anything. A collector that is down must not fail a review. */
export async function exportOtlp(report: ReviewReport, target: OtlpTarget): Promise<string | null> {
  const { traces, metrics } = otlpPayloads(report, target.service);
  const send = async (url: string, body: object) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { ...target.headers, "content-type": "application/json" },
      body: JSON.stringify(body),
      // The headers can hold a key, so they only go where they were meant to.
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`status ${response.status}`);
  };
  const results = await Promise.allSettled([send(target.traces, traces), send(target.metrics, metrics)]);
  const failures = results.filter((r) => r.status === "rejected").map((r) => (r.reason as Error).message);
  return failures.length > 0 ? failures.join("; ") : null;
}
