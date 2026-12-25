import type { Config } from "../config/schema.ts";
import type { GeneratedFinding, Judgement } from "../contracts.ts";
import type { GitRepo } from "../git/repo.ts";
import type { ModelProvider, ModelReply, ModelRequest } from "../models/provider.ts";
import { runPipeline } from "../orchestrator/pipeline.ts";
import { sha256 } from "../security/hash.ts";
import { Telemetry } from "../telemetry/telemetry.ts";
import { POLICY_VERSION } from "../version.ts";
import { git } from "./harness.ts";

/** Output tokens for each reply, thinking included. Estimates, to be replaced with what real reviews report. */
const OUTPUT: Record<ModelRequest<unknown>["task"], number> = {
  generate: 800,
  overview: 500,
  "direct-review": 1500,
  counterexample: 600,
  judge: 1200,
  "second-judge": 1800,
  rerank: 300,
  revalidate: 800,
  reproduce: 1500,
  explain: 1500,
  match: 300,
};
/** What each further finding in a call adds. */
const MORE_PER_FINDING = 500;
const CHARS_PER_TOKEN = 3.5;
const PROPOSALS_PER_CALL = 1;
/** Of five proposals, how many the judge accepts. */
const ACCEPTED_OF_FIVE = 2;

/** Gives replies of a realistic size that mean nothing. The same commit always gets the same replies. */
export class StandInProvider implements ModelProvider {
  readonly name = "stand-in";
  private proposed = 0;

  constructor(private readonly outputScale = 1) {}

  async countTokens<T>(request: ModelRequest<T>): Promise<number> {
    return Math.ceil((request.system.length + request.user.length) / CHARS_PER_TOKEN);
  }

  async generate<T>(request: ModelRequest<T>): Promise<ModelReply> {
    const input = await this.countTokens(request);
    const { value, findings } = this.reply(request);
    const output = OUTPUT[request.task] + MORE_PER_FINDING * Math.max(0, findings - 1);
    return {
      text: JSON.stringify(value),
      stop: "complete",
      usage: { input, output: Math.round(output * this.outputScale), cacheRead: 0, cacheWrite: 0 },
    };
  }

  private reply({ task, user }: ModelRequest<unknown>): { value: unknown; findings: number } {
    switch (task) {
      case "generate":
      case "direct-review":
      case "overview": {
        const findings = Array.from({ length: PROPOSALS_PER_CALL }, () => this.propose(user)).filter((f) => f !== null);
        return { value: { findings }, findings: findings.length };
      }
      case "counterexample":
        return { value: { challenges: [], lookups: [] }, findings: 1 };
      case "judge":
      case "second-judge": {
        const judgements = [...user.matchAll(/^Proposed finding (F-(\d+)):[\s\S]*?^Anchored at: (E-\d+)/gm)].map((m) =>
          judgement(m[1]!, m[3]!, Number(m[2]) % 5 < ACCEPTED_OF_FIVE),
        );
        return { value: { judgements }, findings: judgements.length };
      }
      case "explain":
        return { value: { overview: "", behaviour: [], stops: [], flow: [], useful: false }, findings: 1 };
      default:
        throw new Error(`A replay has no reply for ${task}`);
    }
  }

  /** Points at a real changed line, so that it passes every check that needs no model. */
  private propose(user: string): GeneratedFinding | null {
    const lines = [...user.matchAll(/<evidence id="([^"]+)" kind="change"[^>]*>\n([\s\S]*?)\n<\/evidence>/g)].flatMap(
      (item) => [...item[2]!.matchAll(/^ *\d+ \+ \| (.*\w{4}.*)$/gm)].map((m) => ({ id: item[1]!, quote: m[1]! })),
    );
    if (lines.length === 0) return null;
    const n = ++this.proposed;
    const { id, quote } = lines[(n * 7) % lines.length]!;
    const word = sha256(String(n)).slice(0, 12);
    return {
      category: "correctness",
      severity: n % 3 === 0 ? "high" : "medium",
      title: `Stand-in ${word}`,
      claim: `Claim ${word}`,
      trigger_condition: "Always",
      impact: "None",
      root_cause: `Cause ${word}`,
      anchor_evidence_id: id,
      anchor_quote: quote,
      evidence_ids: [id],
      symbols: [],
      assumptions: [],
      remediation: "Nothing",
    };
  }
}

const judgement = (id: string, evidence: string, accept: boolean): Judgement => ({
  finding_id: id,
  duplicate_of: "",
  supporting_evidence_ids: [evidence],
  contradicting_evidence_ids: [],
  missing_evidence: [],
  unresolved_assumptions: [],
  decision_reason: "Stand-in",
  present_in_base: "no",
  technical_correctness: 95,
  evidence_sufficiency: 95,
  regression_relevance: 100,
  actionability: 95,
  verified_severity: "medium",
  verdict: accept ? "accept" : "reject",
});

export interface Replayed {
  commit: string;
  /** Added and removed. */
  lines: number;
  complete: boolean;
  reasons: string[];
  calls: number;
  costMicros: number;
}

/** Reviews one commit of a repository's history. */
export async function replay(
  repo: GitRepo,
  { sha, parent, lines }: { sha: string; parent: string; lines: number },
  config: Config,
  provider: ModelProvider,
  signal: AbortSignal,
): Promise<Replayed> {
  const result = await runPipeline({
    snapshot: {
      repositoryId: 0,
      repository: "replay",
      pullRequest: 0,
      baseSha: parent,
      headSha: sha,
      mergeBaseSha: parent,
      configDigest: "",
      policyVersion: POLICY_VERSION,
    },
    repo,
    config,
    rulesText: "",
    provider,
    telemetry: new Telemetry("error"),
    signal,
    pullRequest: { title: "", body: "" },
    retryBackoffMs: 1,
  });
  // Part of what a real review costs.
  await result.explain();
  return {
    commit: sha,
    lines,
    complete: result.status === "complete",
    reasons: result.statusReasons,
    calls: result.budget.calls,
    costMicros: result.budget.spentMicros,
  };
}

const SIZES = [
  { name: "under 50 lines", max: 49 },
  { name: "50 to 199", max: 199 },
  { name: "200 to 499", max: 499 },
  { name: "500 and more", max: Infinity },
];

export function bySize(
  rows: Replayed[],
): { size: string; commits: number; incomplete: number; meanCostMicros: number; meanCalls: number }[] {
  let from = 0;
  return SIZES.map(({ name, max }) => {
    const group = rows.filter((r) => r.lines >= from && r.lines <= max);
    from = max + 1;
    const mean = (pick: (r: Replayed) => number) =>
      group.length === 0 ? 0 : group.reduce((n, r) => n + pick(r), 0) / group.length;
    return {
      size: name,
      commits: group.length,
      incomplete: group.filter((r) => !r.complete).length,
      meanCostMicros: mean((r) => r.costMicros),
      meanCalls: mean((r) => r.calls),
    };
  });
}

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|cs|kt|swift|scala|c|cc|cpp|h|hpp|sql|proto|tf)$/;

/** The latest commits on the main line that changed code. A merge counts as one change. */
export async function codeCommits(
  dir: string,
  limit: number,
): Promise<{ sha: string; parent: string; lines: number }[]> {
  const out: { sha: string; parent: string; lines: number }[] = [];
  const log = await git(
    dir,
    "log",
    "--first-parent",
    "--diff-merges=first-parent",
    "--numstat",
    "--format=commit %H %P",
    `--max-count=${limit * 5}`,
  );
  for (const record of log.split(/^commit /m).slice(1)) {
    const [head, ...files] = record.split("\n").filter(Boolean);
    const [sha, parent] = head!.split(" ");
    const stats = files.map((f) => f.split("\t"));
    if (!sha || !parent || !stats.some((s) => CODE.test(s[2] ?? ""))) continue;
    out.push({
      sha,
      parent,
      lines: stats.reduce((n, [added, removed]) => n + (Number(added) || 0) + (Number(removed) || 0), 0),
    });
    if (out.length === limit) break;
  }
  return out;
}
