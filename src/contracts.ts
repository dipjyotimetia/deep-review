import * as z from "zod/v4";

// ---------------------------------------------------------------------------
// Shared vocabulary
// ---------------------------------------------------------------------------

export const CATEGORIES = [
  "correctness",
  "security",
  "concurrency",
  "reliability",
  "data-integrity",
  "api-compatibility",
  "performance",
  "test-regressions",
  "style",
  "documentation",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const SEVERITY_RANK: Record<Severity, number> = { critical: 3, high: 2, medium: 1, low: 0 };

/** What a review may not lose without telling anybody. */
export const isSerious = (f: { category: Category; severity: Severity }): boolean =>
  f.severity === "critical" || (f.severity === "high" && f.category === "security");

export type Revision = "base" | "head";
export type Side = "LEFT" | "RIGHT";

export interface LineRange {
  start: number;
  end: number;
}

// ---------------------------------------------------------------------------
// Snapshot and change units
// ---------------------------------------------------------------------------

/** Everything a review refers to. Immutable: a change to any SHA makes the review stale. */
export interface ReviewSnapshot {
  readonly repositoryId: number;
  readonly repository: string;
  readonly pullRequest: number;
  /** Tip of the target branch. Trusted: configuration and rules are read from here. */
  readonly baseSha: string;
  readonly headSha: string;
  /** What the PR is diffed against. Not the same as baseSha once the target branch moves on. */
  readonly mergeBaseSha: string;
  readonly configDigest: string;
  readonly policyVersion: string;
}

export type ChangeType = "added" | "modified" | "deleted" | "renamed";

export interface ChangeUnit {
  id: string;
  /** The same for the same change to the same code, wherever it moves in the file. */
  key: string;
  path: string;
  oldPath: string;
  language: string;
  /** Innermost enclosing definition, or "" for file-level code. */
  symbol: string;
  symbolKind: string;
  changeType: ChangeType;
  oldRanges: LineRange[];
  newRanges: LineRange[];
  /** Full extent of the enclosing definition in each revision, when there is one. */
  headExtent: LineRange | null;
  baseExtent: LineRange | null;
  addedLines: string[];
  removedLines: string[];
  /** Identifiers used on the changed lines. */
  dependencies: string[];
  riskFactors: string[];
  riskScore: number;
  categories: Category[];
}

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

export type EvidenceKind = "change" | "base" | "imports" | "definition" | "caller" | "test" | "text";

export interface Evidence {
  id: string;
  kind: EvidenceKind;
  path: string;
  revision: Revision;
  commitSha: string;
  startLine: number;
  endLine: number;
  symbol: string;
  contentHash: string;
  /** Raw source. Never logged and never written to the report. */
  content: string;
}

// ---------------------------------------------------------------------------
// Model contracts. These schemas are sent as structured output formats, then
// enforced again locally: format compliance is not factual correctness.
// ---------------------------------------------------------------------------

export const GeneratedFindingSchema = z.object({
  category: z.enum(CATEGORIES),
  severity: z.enum(SEVERITIES),
  title: z.string().describe("Specific defect in under 12 words"),
  claim: z.string().describe("What goes wrong, stated as a fact that the evidence can confirm or refute"),
  trigger_condition: z.string().describe("Concrete input, state or timing that makes it happen"),
  impact: z.string().describe("Observable consequence"),
  root_cause: z.string().describe("Which changed code causes it, and why"),
  anchor_evidence_id: z.string().describe("ID of the evidence item containing the defective line"),
  anchor_quote: z
    .string()
    .describe("The single most relevant changed source line, copied exactly, without its line number"),
  evidence_ids: z.array(z.string()).describe("Every evidence ID the claim relies on"),
  symbols: z
    .array(z.string())
    .describe("Functions, types and variables the claim names, exactly as written in the code"),
  assumptions: z.array(z.string()).describe("Anything the claim needs that the evidence does not show"),
  remediation: z.string().describe("The smallest fix, in one or two sentences"),
});
export type GeneratedFinding = z.infer<typeof GeneratedFindingSchema>;

export const GenerationSchema = z.object({ findings: z.array(GeneratedFindingSchema) });

/**
 * What a judge may ask for. It names things, and our own code reads them from the commits, so this is not a tool
 * that runs anything.
 */
export const LookupSchema = z.object({
  kind: z.enum(["definition", "callers", "lines", "base", "text"]),
  target: z
    .string()
    .describe(
      'definition, callers: one name. lines: "path:start-end" in the new version. base: a name or "path:start-end" before the change. text: exact text to search for in all files, settings included',
    ),
});
export type Lookup = z.infer<typeof LookupSchema>;

export const CounterexampleSchema = z.object({
  challenges: z.array(
    z.object({
      argument: z.string().describe("A concrete reason the finding may be wrong"),
      evidence_ids: z.array(z.string()),
    }),
  ),
  lookups: z.array(LookupSchema).describe("Code that could disprove the finding"),
});
export type Counterexamples = z.infer<typeof CounterexampleSchema>;

/**
 * The order matters. Models write the fields from top to bottom, so the evidence and the reasoning come first and
 * the verdict last. The other way round, the reason would only defend a verdict that is already written down.
 */
export const VerdictSchema = z.object({
  supporting_evidence_ids: z.array(z.string()),
  contradicting_evidence_ids: z.array(z.string()),
  missing_evidence: z.array(LookupSchema).describe("Code that is needed to decide; empty if none"),
  unresolved_assumptions: z.array(z.string()),
  decision_reason: z.string().describe("One or two sentences citing evidence IDs"),
  present_in_base: z
    .enum(["no", "unchanged", "worsened", "unknown"])
    .describe("Whether the defect already exists in the base revision"),
  technical_correctness: z.number().describe("0 to 100"),
  evidence_sufficiency: z.number().describe("0 to 100"),
  regression_relevance: z.number().describe("0 to 100"),
  actionability: z.number().describe("0 to 100"),
  verified_severity: z.enum(SEVERITIES),
  verdict: z.enum(["accept", "reject", "abstain"]),
});
export type Verdict = z.infer<typeof VerdictSchema>;

const about = {
  finding_id: z.string(),
  duplicate_of: z.string().describe("ID of another listed finding with the same root cause, or empty"),
};
/** Several findings about the same code are judged in one call, each on its own. */
export const JudgementsSchema = z.object({ judgements: z.array(z.object({ ...about, ...VerdictSchema.shape })) });
export type Judgement = z.infer<typeof JudgementsSchema>["judgements"][number];
/** Only for an experiment: which order judges better is a question for measurements. */
const { verdict, ...reasons } = VerdictSchema.shape;
export const VerdictFirstSchema = z.object({ judgements: z.array(z.object({ ...about, verdict, ...reasons })) });

export const RevalidationSchema = z.object({
  supporting_evidence_ids: z.array(z.string()),
  reason: z.string().describe("One sentence that says what the evidence shows"),
  status: z.enum(["fixed", "withdrawn", "present", "unclear"]),
});

export const ReproductionSchema = z.object({
  possible: z.boolean(),
  test_code: z.string().describe("Complete contents of the test file, or empty"),
});

/** Explains the change to its reviewer. `useful` comes last, because the model decides it after it has read everything. */
export const WalkthroughSchema = z.object({
  overview: z.string(),
  behaviour: z.array(z.object({ area: z.string(), before: z.string(), after: z.string() })),
  stops: z.array(
    z.object({
      title: z.string().describe("Under 10 words"),
      evidence_ids: z.array(z.string()).describe("The places to read at this stop"),
      explanation: z.string().describe("Two to four sentences"),
      check: z.string().describe("One thing to try or confirm, or empty"),
    }),
  ),
  flow: z.array(
    z.object({
      from: z.string().describe("Evidence ID"),
      to: z.string().describe("Evidence ID"),
      label: z.string().describe("What moves, in a few words"),
    }),
  ),
  useful: z.boolean(),
});
export type WalkthroughReply = z.infer<typeof WalkthroughSchema>;

export const RerankSchema = z.object({
  ordered_ids: z.array(z.string()),
  duplicates: z.array(z.object({ id: z.string(), duplicate_of: z.string() })),
});

// ---------------------------------------------------------------------------
// Findings as they move through the pipeline
// ---------------------------------------------------------------------------

export interface Anchor {
  path: string;
  line: number;
  side: Side;
  /** Source text of the anchored line, used for the fingerprint. */
  text: string;
}

export interface Candidate {
  id: string;
  /** "llm" or a static rule ID. Kept away from the judge to avoid anchoring it. */
  origin: string;
  /** True only for static rules whose match is itself proof. */
  deterministicProof: boolean;
  unitId: string;
  category: Category;
  severity: Severity;
  title: string;
  claim: string;
  triggerCondition: string;
  impact: string;
  rootCause: string;
  remediation: string;
  anchorEvidenceId: string;
  anchorQuote: string;
  evidenceIds: string[];
  symbols: string[];
  assumptions: string[];
  /** Names in the finding that are nowhere in the repository. A check that is missing has such a name. */
  unknownNames?: string[];
}

export interface VerifiedCandidate extends Candidate {
  anchor: Anchor;
  symbol: string;
  priority: number;
}

/** E0 intuition, E1 diff only, E2 source-backed, E3 verified path, E4 deterministic proof. */
export type EvidenceLevel = "E0" | "E1" | "E2" | "E3" | "E4";

export interface JudgedFinding extends VerifiedCandidate {
  verdict: Verdict;
  evidenceLevel: EvidenceLevel;
  /** How many independent judgements agreed. 0 for deterministic proofs. */
  judgements: number;
  /** Models that accepted it, as "provider/model". */
  judges: string[];
}

export interface ApprovedFinding extends JudgedFinding {
  finalSeverity: Severity;
  quality: number;
  fingerprint: string;
  /** Why nobody confirmed it. It is published as a question for a person, and only when it is serious. */
  doubt?: string;
}

export type ReviewStatus = "complete" | "partial" | "skipped" | "failed" | "stale";

/** "asked" is a serious finding that the judges could not settle, published as a question. */
export type Outcome = "published" | "asked" | "rejected" | "abstained" | "duplicate" | "suppressed" | "overflow";

/** Audit record for one hypothesis. Contains no source code. */
export interface FindingRecord {
  id: string;
  origin: string;
  outcome: Outcome;
  gate: string;
  reason: string;
  title: string;
  category: Category;
  severity: Severity;
  path: string;
  line: number | null;
  evidence: { id: string; path: string; revision: Revision; lines: string; hash: string }[];
  verdict: Omit<Verdict, "missing_evidence"> | null;
  evidenceLevel: EvidenceLevel;
  quality: number | null;
  fingerprint: string | null;
}
