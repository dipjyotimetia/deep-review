import { join, posix } from "node:path";
import type { Candidate, ChangeUnit } from "../contracts.ts";
import type { GitRepo } from "../git/repo.ts";
import type { EvidenceBundle } from "../retrieval/retriever.ts";
import type { Telemetry } from "../telemetry/telemetry.ts";
import { hypothesis, type RuleText } from "./static.ts";

const TIMEOUT_MS = 30_000;
const LANGUAGES = ["typescript", "tsx"];

const RULES = {
  "typescript/floating-promise": {
    category: "reliability",
    severity: "medium",
    title: "Promise is neither awaited nor handled",
    claim: "The call returns a promise that is not awaited, returned or given a rejection handler.",
    trigger: "The operation fails, or later code expects it to have finished.",
    impact: "The error becomes an unhandled rejection, and the following code runs too early.",
    fix: "Await the call, or attach a catch handler if it is meant to run in the background.",
  },
  "typescript/promise-condition": {
    category: "correctness",
    severity: "high",
    title: "Promise used as a condition",
    claim: "The condition tests a promise object, which is always truthy, instead of the value it resolves to.",
    trigger: "The condition is evaluated and the promise resolves to a falsy value.",
    impact: "The branch no longer depends on the result.",
    fix: "Await the promise in the condition.",
  },
  "typescript/async-foreach": {
    category: "reliability",
    severity: "medium",
    title: "forEach does not wait for its async callback",
    claim: "Array.forEach ignores the promises that the callback returns.",
    trigger: "Code after the loop needs the work to be done, or the callback throws.",
    impact: "The following code runs too early, and errors become unhandled rejections.",
    fix: "Use for...of with await, or await Promise.all over map.",
  },
  "typescript/missing-case": {
    category: "correctness",
    severity: "medium",
    title: "Switch does not cover every value",
    claim: "The switch has no default and does not handle",
    trigger: "The value is one of those.",
    impact: "No branch runs, without an error.",
    fix: "Handle the missing values, or add a default that fails loudly.",
  },
} as const satisfies Record<string, RuleText>;

export interface TypedMatch {
  rule: keyof typeof RULES;
  path: string;
  line: number;
  names: string[];
}

export type WorkerRequest =
  /** `targets` holds the added lines of every changed file, `configs` the text of every tsconfig. */
  | { type: "check"; targets: Record<string, number[]>; paths: string[]; configs: Record<string, string> }
  | { type: "files"; files: Record<string, string> };
export type WorkerReply = { type: "read"; paths: string[] } | { type: "result"; matches: TypedMatch[] };

/** Rules that need types. A match is a hypothesis for the judge, like every other rule's. */
export async function analyseTypes(
  units: ChangeUnit[],
  bundles: Map<string, EvidenceBundle>,
  repo: GitRepo,
  headSha: string,
  telemetry: Telemetry,
  signal: AbortSignal,
): Promise<Omit<Candidate, "id">[]> {
  const typed = units.filter((u) => LANGUAGES.includes(u.language) && u.changeType !== "deleted");
  if (typed.length === 0) return [];
  const targets: Record<string, number[]> = {};
  for (const u of typed)
    (targets[u.path] ??= []).push(
      ...u.newRanges.flatMap((r) => Array.from({ length: r.end - r.start + 1 }, (_, i) => r.start + i)),
    );

  let matches: TypedMatch[];
  try {
    matches = await runWorker(targets, repo, headSha, signal);
  } catch (error) {
    // The other rules and the models still look at this code.
    telemetry.log("info", "type analysis skipped", { reason: error instanceof Error ? error.message : "unknown" });
    telemetry.count("review_type_analysis_failures_total");
    return [];
  }
  return matches.flatMap(({ rule, path, line, names }) => {
    const unit = typed.find((u) => u.path === path && u.newRanges.some((r) => line >= r.start && line <= r.end));
    const bundle = unit && bundles.get(unit.id);
    const evidence = bundle?.change.find((e) => e.revision === "head" && line >= e.startLine && line <= e.endLine);
    const quote = evidence?.content.split("\n")[line - evidence.startLine];
    if (!unit || !evidence || !quote || unit.removedLines.some((l) => l.trim() === quote.trim())) return [];
    const text: RuleText = RULES[rule];
    return [
      hypothesis(
        rule,
        names.length > 0 ? { ...text, claim: `${text.claim} ${names.join(", ")}.` } : text,
        unit,
        evidence,
        quote,
      ),
    ];
  });
}

async function runWorker(
  targets: Record<string, number[]>,
  repo: GitRepo,
  sha: string,
  signal: AbortSignal,
): Promise<TypedMatch[]> {
  const paths = [...(await repo.tree(sha)).keys()].filter((p) => /\.([cm]?[jt]sx?|json)$/.test(p));
  const read = async (wanted: string[]): Promise<Record<string, string>> => {
    await repo.preload(sha, wanted);
    const out: Record<string, string> = {};
    for (const path of wanted) out[path] = (await repo.read(sha, path)) ?? "";
    return out;
  };
  const configs = await read(paths.filter((p) => /^tsconfig.*\.json$/.test(posix.basename(p))).slice(0, 100));

  const { promise, resolve, reject } = Promise.withResolvers<TypedMatch[]>();
  const extension = import.meta.path.endsWith(".ts") ? "ts" : "js";
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "--no-install", join(import.meta.dir, `typescript-worker.${extension}`)],
    {
      // It works on untrusted code and needs no secrets, so it gets none.
      env: {},
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      killSignal: "SIGKILL",
      ipc(message: WorkerReply) {
        if (message.type === "result") resolve(message.matches);
        else read(message.paths).then((files) => child.send({ type: "files", files } satisfies WorkerRequest), reject);
      },
      onExit: () => reject(new Error("the type checker stopped or ran out of time")),
    },
  );
  child.send({ type: "check", targets, paths, configs } satisfies WorkerRequest);
  try {
    return await promise;
  } finally {
    child.kill("SIGKILL");
  }
}
