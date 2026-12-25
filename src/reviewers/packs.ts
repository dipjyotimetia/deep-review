import cloudRun from "../../rules/cloud-run.md" with { type: "text" };
import githubActions from "../../rules/github-actions.md" with { type: "text" };
import go from "../../rules/go.md" with { type: "text" };
import grpc from "../../rules/grpc.md" with { type: "text" };
import kafka from "../../rules/kafka.md" with { type: "text" };
import kubernetes from "../../rules/kubernetes.md" with { type: "text" };
import opentelemetry from "../../rules/opentelemetry.md" with { type: "text" };
import postgres from "../../rules/postgres.md" with { type: "text" };
import python from "../../rules/python.md" with { type: "text" };
import rust from "../../rules/rust.md" with { type: "text" };
import security from "../../rules/security.md" with { type: "text" };
import temporal from "../../rules/temporal.md" with { type: "text" };
import terraform from "../../rules/terraform.md" with { type: "text" };
import typescript from "../../rules/typescript.md" with { type: "text" };
import type { Category, ChangeUnit } from "../contracts.ts";

interface Pack {
  name: string;
  text: string;
  applies: (unit: ChangeUnit, code: string) => boolean;
}

const language =
  (...ids: string[]) =>
  (u: ChangeUnit) =>
    ids.includes(u.language);
const mentions = (pattern: RegExp) => (_: ChangeUnit, code: string) => pattern.test(code);

/** Domain knowledge is added to a pass when the change calls for it. It is not one more agent on every PR. */
const PACKS: Pack[] = [
  { name: "Security", text: security, applies: (u) => u.categories.includes("security") },
  { name: "Go", text: go, applies: language("go") },
  { name: "TypeScript and JavaScript", text: typescript, applies: language("typescript", "tsx", "javascript") },
  { name: "Python", text: python, applies: language("python") },
  { name: "Rust", text: rust, applies: language("rust") },
  { name: "Terraform", text: terraform, applies: language("terraform") },
  { name: "GitHub Actions", text: githubActions, applies: (u) => /^\.github\/(workflows|actions)\//.test(u.path) },
  {
    name: "Temporal",
    text: temporal,
    applies: mentions(/\bworkflow\.\w+\(|proxyActivities|temporalio|go\.temporal\.io/),
  },
  { name: "Kafka", text: kafka, applies: mentions(/kafka|CommitMessages|commitSync|ConsumerRecord/i) },
  { name: "gRPC", text: grpc, applies: (u, code) => u.language === "protobuf" || /\bgrpc\b/i.test(code) },
  {
    name: "PostgreSQL",
    text: postgres,
    applies: (u, code) => u.language === "sql" || /pgx|psycopg|database\/sql|postgres/i.test(code),
  },
  {
    name: "Kubernetes",
    text: kubernetes,
    applies: (u, code) => u.language === "yaml" && /\b(apiVersion|containers|kind):/.test(code),
  },
  { name: "OpenTelemetry", text: opentelemetry, applies: mentions(/opentelemetry|\btracer\.\w+|otel\./i) },
  { name: "Cloud Run", text: cloudRun, applies: mentions(/cloud_run|run\.googleapis\.com|K_SERVICE/) },
];

export function packsFor(units: ChangeUnit[], code: string): { name: string; text: string }[] {
  return PACKS.filter((p) => units.some((u) => p.applies(u, code))).slice(0, 5);
}

export const LENSES: Record<Category, string> = {
  correctness: "Correctness: logic errors, edge cases, wrong state transitions, inverted or off-by-one conditions.",
  security: "Security: authentication and authorisation gaps, injection, exposed secrets, unsafe defaults.",
  concurrency: "Concurrency: races, deadlocks, lost atomicity, shared state without synchronisation.",
  reliability: "Reliability: missing timeouts, unsafe retries, duplicate execution, leaked resources, lost errors.",
  "data-integrity": "Data integrity: transactions, migrations, partial writes, inconsistent or corrupted state.",
  "api-compatibility":
    "API compatibility: contract, serialisation and schema changes that break existing callers or stored data.",
  performance: "Performance: only regressions the evidence demonstrates, such as a query per item or unbounded growth.",
  "test-regressions":
    "Tests: assertions that were weakened or removed so that a specific behaviour is no longer checked.",
  style: "Style: only violations of a convention the repository states.",
  documentation: "Documentation: only statements that the change makes false.",
};
