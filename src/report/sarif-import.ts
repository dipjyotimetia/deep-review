import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod/v4";
import type { RuleText } from "../analysis/static.ts";
import { hypothesis } from "../analysis/static.ts";
import { isSerious, SEVERITY_RANK, type Candidate, type ChangeUnit, type Severity } from "../contracts.ts";
import type { EvidenceBundle } from "../retrieval/retriever.ts";
import { decoded, redactSecrets, revealInvisible } from "../security/text.ts";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 20;
const MAX_RESULTS = 50_000;
/** Linters like to repeat themselves. The judge has to be paid for each of these. */
/** For what is not serious. The serious ones are all judged, and what the budget does not cover is left for the next run. */
const MAX_MINOR = 20;

const Rules = z
  .array(
    z.object({
      id: z.string(),
      properties: z
        .object({
          "security-severity": z.union([z.string(), z.number()]).optional(),
          tags: z.array(z.string()).optional(),
        })
        .optional(),
    }),
  )
  .nullish()
  .catch(null);

const Sarif = z.object({
  runs: z.array(
    z.object({
      tool: z.object({
        driver: z.object({ name: z.string(), rules: Rules }),
        extensions: z
          .array(z.object({ rules: Rules }))
          .nullish()
          .catch(null),
      }),
      originalUriBaseIds: z.unknown().optional(),
      results: z
        .array(
          z.object({
            ruleId: z.string().optional(),
            level: z.string().optional(),
            message: z.object({ text: z.string().optional() }),
            locations: z
              .array(
                z.object({
                  physicalLocation: z
                    .object({
                      artifactLocation: z.object({ uri: z.string().optional() }).optional(),
                      region: z.object({ startLine: z.int().positive().optional() }).optional(),
                    })
                    .optional(),
                }),
              )
              .optional(),
            suppressions: z.array(z.unknown()).nullish(),
          }),
        )
        .nullish(),
    }),
  ),
});

export interface LinterResult {
  origin: string;
  message: string;
  level: string;
  /** GitHub's scale from 0 to 10, for tools that give one. */
  score?: number;
  security?: boolean;
  uri: string;
  line: number;
}

/**
 * Results of tools that need a build, such as CodeQL, golangci-lint or clippy. They ran in another job, next to
 * code from the pull request, so nothing in these files is trusted. A bad file is an error, not an empty result.
 */
export async function readSarif(paths: string[]): Promise<LinterResult[]> {
  const files: string[] = [];
  for (const path of paths) {
    if ((await lstat(path)).isDirectory())
      files.push(
        ...(await readdir(path))
          .filter((n) => /\.(sarif|sarif\.json)$/.test(n))
          .sort()
          .map((n) => join(path, n)),
      );
    else files.push(path);
  }
  if (files.length > MAX_FILES) throw new Error(`More than ${MAX_FILES} SARIF files`);
  const out: LinterResult[] = [];
  for (const file of files) {
    const info = await lstat(file);
    if (!info.isFile() || info.size > MAX_FILE_BYTES)
      throw new Error("A SARIF file is not a regular file, or is too large");
    let sarif: z.infer<typeof Sarif>;
    try {
      sarif = Sarif.parse(await Bun.file(file).json());
    } catch {
      throw new Error("A SARIF file could not be read. SARIF 2.1.0 is supported");
    }
    for (const run of sarif.runs) {
      const rules = new Map(
        [run.tool.driver, ...(run.tool.extensions ?? [])].flatMap((t) => t.rules ?? []).map((r) => [r.id, r]),
      );
      for (const r of run.results ?? []) {
        const where = r.locations?.[0]?.physicalLocation;
        const uri = where?.artifactLocation?.uri;
        if (r.suppressions?.length || !uri || !where.region?.startLine || r.level === "none") continue;
        if (out.length >= MAX_RESULTS) throw new Error(`More than ${MAX_RESULTS} results in the SARIF files`);
        const about = rules.get(r.ruleId ?? "")?.properties;
        const score = Number(about?.["security-severity"] ?? Number.NaN);
        out.push({
          ...(Number.isFinite(score) ? { score } : {}),
          security: Number.isFinite(score) || (about?.tags?.includes("security") ?? false),
          origin: `${name(run.tool.driver.name)}/${name(r.ruleId ?? "result")}`,
          message: r.message.text ?? "",
          level: r.level ?? "warning",
          uri,
          line: where.region.startLine,
        });
      }
    }
  }
  return out;
}

/** Names end up in comments, so they are limited to characters that mean nothing there. */
const name = (raw: string): string => raw.replace(/[^\w.\-/]+/g, "-").slice(0, 80) || "unknown";

function severityOf({ level, score }: LinterResult): Severity {
  if (score !== undefined) return score >= 9 ? "critical" : score >= 7 ? "high" : score >= 4 ? "medium" : "low";
  return level === "error" ? "high" : level === "warning" ? "medium" : "low";
}

/**
 * Results on lines that the pull request changed become hypotheses for the judge. A linter's word is no proof. The
 * worst come first, and `left` says how many there was no room for.
 */
export function linterFindings(
  results: LinterResult[],
  units: ChangeUnit[],
  bundles: Map<string, EvidenceBundle>,
): { found: Omit<Candidate, "id">[]; left: number } {
  const byPath = Map.groupBy(units, (u) => u.path);
  const found: Omit<Candidate, "id">[] = [];
  let left = 0;
  for (const r of results.toSorted((a, b) => SEVERITY_RANK[severityOf(b)] - SEVERITY_RANK[severityOf(a)])) {
    const path = [...suffixes(r.uri)].find((p) => byPath.has(p));
    const unit = byPath.get(path ?? "")?.find((u) => u.newRanges.some((x) => r.line >= x.start && r.line <= x.end));
    const evidence =
      unit &&
      bundles.get(unit.id)?.change.find((e) => e.revision === "head" && r.line >= e.startLine && r.line <= e.endLine);
    const line = evidence?.content.split("\n")[r.line - evidence.startLine];
    if (!unit || !evidence || !line?.trim()) continue;
    const message = redactSecrets(revealInvisible(r.message)).replace(/\s+/g, " ").trim().slice(0, 400);
    const text: RuleText = {
      category: r.security || /secur|inject|xss|cwe|taint/i.test(r.origin) ? "security" : "correctness",
      severity: severityOf(r),
      title: `Reported by ${r.origin}`.slice(0, 100),
      claim: message || "The tool gave no message.",
      trigger: "The changed line runs.",
      impact: "Described by the tool's message.",
      fix: "Follow the tool's advice for this rule.",
    };
    if (!isSerious(text) && found.length >= MAX_MINOR) left++;
    else found.push(hypothesis(`linter/${r.origin}`, text, unit, evidence, line));
  }
  return { found, left };
}

/** Tools write absolute paths, `file://` addresses or paths relative to anything. The longest match wins. */
function* suffixes(uri: string): Generator<string> {
  const path = decoded(uri.replace(/^file:\/\/[^/]*/, "").replaceAll("\\", "/")).replace(/^(\.?\/)+/, "");
  const absolute = /^(file:|\/|[A-Za-z]:)/.test(uri);
  yield path;
  if (!absolute) return;
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) yield path.slice(i + 1);
}
