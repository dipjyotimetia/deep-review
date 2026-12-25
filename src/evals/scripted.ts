import type { Category, Revision, Severity, Verdict } from "../contracts.ts";
import { estimateTokens } from "../evidence/store.ts";
import type { ModelProvider, ModelReply, ModelRequest } from "../models/provider.ts";

/** A model reply written down in advance, with locations in place of evidence IDs. */
export interface ScriptedFinding {
  /** Which reviewer proposes it. The default is the cheap one. */
  by?: "generate" | "direct-review" | "both";
  title: string;
  claim: string;
  category: Category;
  severity: Severity;
  trigger?: string;
  impact?: string;
  rootCause?: string;
  remediation?: string;
  anchor: { path: string; quote: string; revision?: Revision };
  /** Replaces the evidence ID to imitate a model that makes one up. */
  fakeEvidenceId?: string;
  symbols?: string[];
  assumptions?: string[];
  verdict?: Partial<Verdict>;
  /** Used for the second judge. Falls back to `verdict`. */
  secondVerdict?: Partial<Verdict>;
  /** The answer when the finding is checked again. The default looks whether the line is still there. */
  recheck?: { status: "fixed" | "withdrawn" | "present" | "unclear"; reason: string };
}

interface ShownEvidence {
  id: string;
  path: string;
  revision: string;
  text: string;
}

function shownEvidence(prompt: string): ShownEvidence[] {
  const item = /<evidence id="([^"]+)" kind="[^"]*" revision="([^"]+)" path="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/evidence>/g;
  return [...prompt.matchAll(item)].map((m) => ({ id: m[1]!, revision: m[2]!, path: m[3]!, text: m[4]! }));
}

/**
 * Replays prepared replies. It exercises every deterministic stage without network access or cost.
 * It says nothing about how well a real model finds defects.
 */
export class ScriptedProvider implements ModelProvider {
  readonly name = "scripted";
  readonly requests: { task: string; model: string; user: string; system: string }[] = [];

  constructor(
    private readonly findings: ScriptedFinding[],
    private readonly test = "",
  ) {}

  async countTokens<T>(request: ModelRequest<T>): Promise<number> {
    return estimateTokens(request.system + request.user);
  }

  async generate<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply> {
    signal.throwIfAborted();
    this.requests.push({ task: request.task, model: request.model, user: request.user, system: request.system });
    const text = JSON.stringify(this.reply(request));
    return {
      text,
      stop: "complete",
      usage: { input: estimateTokens(request.system + request.user), output: estimateTokens(text), cacheRead: 0, cacheWrite: 0 },
    };
  }

  private reply<T>(request: ModelRequest<T>): unknown {
    const evidence = shownEvidence(request.user);
    switch (request.task) {
      case "generate":
      case "direct-review":
        return { findings: this.findings.flatMap((f) => this.propose(f, request.task, evidence)) };
      case "counterexample":
        return { challenges: [], lookup_identifiers: [] };
      case "revalidate": {
        // Fixed when the line that a scripted finding points at is gone from the current code.
        const f = this.findings.find((x) => request.user.includes(x.title));
        const now = evidence.filter((e) => e.revision === "head");
        if (f?.recheck) return { ...f.recheck, supporting_evidence_ids: now.slice(0, 1).map((e) => e.id) };
        const gone = f !== undefined && now.length > 0 && !now.some((e) => e.text.includes(f.anchor.quote));
        return { status: gone ? "fixed" : "present", supporting_evidence_ids: now.slice(0, 1).map((e) => e.id), reason: gone ? "The line was corrected." : "The line is still there." };
      }
      case "match":
        return { matches: [] };
      case "reproduce":
        return { possible: this.test !== "", test_code: this.test };
      case "rerank":
        return { ordered_ids: [...request.user.matchAll(/^(F-\d+) \(/gm)].map((m) => m[1]), duplicates: [] };
      case "judge":
      case "second-judge": {
        const f = this.findings.find((x) => request.user.includes(`Title: ${x.title}\n`));
        const scripted = (request.task === "second-judge" && f?.secondVerdict) || f?.verdict;
        const anchor = /Anchored at: (E-\d+)/.exec(request.user)?.[1] ?? "E-000";
        return { ...DEFAULT_VERDICT, verified_severity: f?.severity ?? "low", supporting_evidence_ids: [anchor], ...scripted };
      }
    }
  }

  private propose(f: ScriptedFinding, task: string, evidence: ShownEvidence[]): unknown[] {
    const by = f.by ?? "generate";
    if (by !== "both" && by !== task) return [];
    const revision = f.anchor.revision ?? "head";
    const inFile = evidence.filter((e) => e.path === f.anchor.path && e.revision === revision);
    const home = inFile.find((e) => e.text.includes(f.anchor.quote)) ?? inFile[0];
    if (!home) return [];
    const id = f.fakeEvidenceId ?? home.id;
    return [
      {
        category: f.category,
        severity: f.severity,
        title: f.title,
        claim: f.claim,
        trigger_condition: f.trigger ?? "The changed code runs.",
        impact: f.impact ?? "The result is wrong.",
        root_cause: f.rootCause ?? f.claim,
        anchor_evidence_id: id,
        anchor_quote: f.anchor.quote,
        evidence_ids: [id],
        symbols: f.symbols ?? [],
        assumptions: f.assumptions ?? [],
        remediation: f.remediation ?? "Restore the previous behaviour.",
      },
    ];
  }
}

const DEFAULT_VERDICT: Verdict = {
  verdict: "accept",
  technical_correctness: 96,
  evidence_sufficiency: 96,
  regression_relevance: 100,
  actionability: 95,
  present_in_base: "no",
  verified_severity: "medium",
  supporting_evidence_ids: [],
  contradicting_evidence_ids: [],
  missing_evidence: [],
  unresolved_assumptions: [],
  decision_reason: "The cited code shows the claimed behaviour.",
};
