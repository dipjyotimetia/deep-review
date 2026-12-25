import type { Category, Judgement, Lookup, Outcome, Revision, Severity, Verdict } from "../contracts.ts";
import { estimateTokens } from "../evidence/store.ts";
import type { ModelProvider, ModelReply, ModelRequest } from "../models/provider.ts";

/** A model reply written down in advance, with locations in place of evidence IDs. */
export interface ScriptedFinding {
  /** Which reviewer proposes it. The default is the cheap one. */
  by?: "generate" | "direct-review" | "both" | "overview";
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
  /** How the pipeline has to end it. Without this, only comments and missed defects count. */
  outcome?: Outcome;
  /** The judge asks for this code first, and only decides once it is shown `shows`. Without it, it abstains. */
  asks?: { lookups: Lookup[]; shows: string }[];
  /** Title of the finding that the judge says this one repeats. "known" stands for the one that already has a comment. */
  duplicateOf?: string;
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
  readonly requests: { task: string; model: string; user: string; system: string; sharedPrefix: number }[] = [];

  constructor(
    private readonly findings: ScriptedFinding[],
    private readonly test = "",
  ) {}

  async countTokens<T>(request: ModelRequest<T>): Promise<number> {
    return estimateTokens(request.system + request.user);
  }

  async generate<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply> {
    signal.throwIfAborted();
    this.requests.push({
      task: request.task,
      model: request.model,
      user: request.user,
      system: request.system,
      sharedPrefix: request.sharedPrefix ?? 0,
    });
    const text = JSON.stringify(this.reply(request));
    return {
      text,
      stop: "complete",
      usage: {
        input: estimateTokens(request.system + request.user),
        output: estimateTokens(text),
        cacheRead: 0,
        cacheWrite: 0,
      },
    };
  }

  private reply<T>(request: ModelRequest<T>): unknown {
    const evidence = shownEvidence(request.user);
    switch (request.task) {
      case "generate":
      case "direct-review":
        return { findings: this.findings.flatMap((f) => this.propose(f, request.task, evidence, request.user)) };
      case "counterexample":
        return { challenges: [], lookups: [] };
      case "overview":
        return { findings: this.findings.flatMap((f) => this.propose(f, request.task, evidence, request.user)) };
      case "revalidate": {
        // Fixed when the line that a scripted finding points at is gone from the current code.
        const f = this.findings.find((x) => request.user.includes(x.title));
        const now = evidence.filter((e) => e.revision === "head");
        if (f?.recheck) return { ...f.recheck, supporting_evidence_ids: now.slice(0, 1).map((e) => e.id) };
        const gone = f !== undefined && now.length > 0 && !now.some((e) => e.text.includes(f.anchor.quote));
        return {
          status: gone ? "fixed" : "present",
          supporting_evidence_ids: now.slice(0, 1).map((e) => e.id),
          reason: gone ? "The line was corrected." : "The line is still there.",
        };
      }
      case "match":
        return { matches: [] };
      case "reproduce":
        return { possible: this.test !== "", test_code: this.test };
      case "explain": {
        // One stop for each place, and one that cites something it was never shown.
        const ids = evidence.map((e) => e.id);
        const stop = (id: string) => ({
          title: `Stop at ${id}`,
          evidence_ids: [id],
          explanation: "This is where the change continues.",
          check: "",
        });
        return {
          overview: "The change does several things.",
          behaviour: [],
          stops: ["E-999", ...ids].map(stop),
          flow: ids.slice(1).map((to, i) => ({ from: ids[i], to, label: "calls" })),
          useful: true,
        };
      }
      case "rerank":
        return { ordered_ids: [...request.user.matchAll(/^(F-\d+) \(/gm)].map((m) => m[1]), duplicates: [] };
      case "judge":
      case "second-judge": {
        const sections = request.user.split(/^Proposed finding (?=F-\d+:$)/m).slice(1);
        return { judgements: sections.map((s) => this.judge(s, sections, request.task === "second-judge", evidence)) };
      }
    }
  }

  private judge(section: string, sections: string[], second: boolean, evidence: ShownEvidence[]): Judgement {
    const about = (title: string | undefined) => sections.find((s) => s.includes(`Title: ${title}\n`))?.slice(0, 5);
    const f = this.findings.find((x) => section.includes(`Title: ${x.title}\n`));
    const anchor = /Anchored at: (E-\d+)/.exec(section)?.[1] ?? "E-000";
    const twin = f?.duplicateOf === "known" ? /^- (K-\d+):/m.exec(section)?.[1] : about(f?.duplicateOf);
    const verdict = {
      ...DEFAULT_VERDICT,
      verified_severity: f?.severity ?? "low",
      supporting_evidence_ids: [anchor],
      ...((second && f?.secondVerdict) || f?.verdict),
    };
    const open = f?.asks?.find((a) => !evidence.some((e) => e.text.includes(a.shows)));
    return {
      finding_id: section.slice(0, 5),
      duplicate_of: twin ?? "",
      ...verdict,
      ...(open ? { verdict: "abstain", missing_evidence: open.lookups, evidence_sufficiency: 60 } : {}),
    };
  }

  private propose(f: ScriptedFinding, task: string, evidence: ShownEvidence[], prompt: string): unknown[] {
    const by = f.by ?? "generate";
    if (by === "both" ? task === "overview" : by !== task) return [];
    // Like a real model, it only finds what it was told to look for.
    if (!/^Use only these categories: (.+)\.$/m.exec(prompt)?.[1]?.split(", ").includes(f.category)) return [];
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
