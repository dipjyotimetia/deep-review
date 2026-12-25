import * as z from "zod/v4";
import { CATEGORIES, isSerious, SEVERITIES, type ApprovedFinding, type Severity } from "../contracts.ts";
import { exactly } from "../policy/publication.ts";
import type { Issue } from "../ranking/dedupe.ts";
import type { Comment } from "./port.ts";
import type { Response } from "./replies.ts";

/**
 * Review state lives in hidden HTML comments on the bot's own comments, so there is no database.
 * Anyone can type such a marker, so it only counts when the bot account wrote the comment.
 */
const CLOSED = ["wont-fix", "rejected", "withdrawn"] as const;
export type Closed = (typeof CLOSED)[number];

const FindingMark = z.object({
  fp: z.string().regex(/^[0-9a-f]{32}$/),
  path: z.string(),
  line: z.number(),
  side: z.enum(["LEFT", "RIGHT"]),
  symbol: z.string(),
  category: z.enum(CATEGORIES),
  severity: z.enum(SEVERITIES).optional(),
  /** Published as a question, because the judges could not settle it. */
  unconfirmed: z.boolean().optional(),
  text: z.string(),
  exact: z.string().optional(),
  /** Commit that the finding was verified against. */
  head: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  /** Commit in which a later review found it fixed. */
  fixed: z.string().optional(),
  /** Settled without a fix. It is not checked again, and not reported again either. */
  closed: z.enum(CLOSED).optional(),
  /** The last reply that was checked against the code. */
  heard: z.number().optional(),
  /** A generated test passes on the base commit and fails on `head`. */
  reproduced: z.boolean().optional(),
});

const SummaryMark = z.object({
  run: z.string(),
  head: z.string().regex(/^[0-9a-f]{40,64}$/),
  mergeBase: z.string(),
  config: z.string(),
  engine: z.string(),
  policy: z.string().optional(),
  complete: z.boolean(),
  /** Keys of the units that need no further look. Missing when that is all of them. */
  done: z
    .string()
    .regex(/^[0-9a-f]*$/)
    .optional(),
  /** What the judge turned down, so that nobody pays for the same proposal twice. */
  rejected: z.array(z.object({ unit: z.string(), fp: z.string(), text: z.string() })).optional(),
  /** How bad the findings are that only the summary names, because they have no comment of their own. */
  listed: z.array(z.enum(SEVERITIES)).optional(),
  /** The comments that stood open. When that has changed since, the summary is no longer right. */
  open: z.array(z.number()).optional(),
});
export type SummaryState = z.infer<typeof SummaryMark>;

const encode = (kind: string, value: unknown): string =>
  `<!-- deep-review:${kind}:v1 ${Buffer.from(JSON.stringify(value)).toString("base64url")} -->`;

function decode<T>(kind: string, schema: z.ZodType<T>, body: string): T | null {
  const m = new RegExp(`<!-- deep-review:${kind}:v1 ([A-Za-z0-9_-]+) -->\\s*$`).exec(body);
  if (!m) return null;
  try {
    const result = schema.safeParse(JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8")));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export interface KnownFinding extends Issue {
  /** As it stands in the comment, so it is already safe to print. */
  title?: string;
  fingerprint: string;
  commentId: number;
  head?: string | undefined;
  closed?: Closed | undefined;
  heard?: number | undefined;
  severity?: Severity | undefined;
  unconfirmed?: boolean | undefined;
  /** A person resolved the thread. */
  resolved?: boolean;
}

/** A comment of an old version does not say how bad it is, so nobody should guess that it is harmless. */
export const serious = ({ severity, category }: Pick<KnownFinding, "severity" | "category">): boolean =>
  severity === undefined || isSerious({ severity, category });

/** The heading and what follows it, for lists. Comments of versions before 0.2 only have their severity in the text. */
const HEADING = /^\*\*(?:Unconfirmed, )?(critical|high|medium|low): (.+)\*\*$/im;

export const findingMark = (f: ApprovedFinding, head: string): string =>
  encode("finding", {
    fp: f.fingerprint,
    path: f.anchor.path,
    line: f.anchor.line,
    side: f.anchor.side,
    symbol: f.symbol,
    category: f.category,
    severity: f.finalSeverity,
    ...(f.doubt === undefined ? {} : { unconfirmed: true }),
    text: `${f.title} ${f.claim} ${f.rootCause}`.slice(0, 1500),
    ...exactly(f),
    head,
  });

const FINDING_MARK = /<!-- deep-review:finding:v1 [A-Za-z0-9_-]+ -->\s*$/;

/** Keeps the original comment readable below the note. Null when the comment is not one of ours. */
export function markDone(body: string, note: string, how: { fixed: string } | { closed: Closed }): string | null {
  const mark = decode("finding", FindingMark, body);
  if (!mark) return null;
  return `${note}\n\n<details><summary>Original finding</summary>\n\n${body.replace(FINDING_MARK, "").trim()}\n\n</details>\n\n${encode("finding", { ...mark, ...how })}`;
}

/** Answers a reply inside the comment, so that nobody gets another notification. */
export function markHeard(body: string, note: string, reply: number): string | null {
  const mark = decode("finding", FindingMark, body);
  if (!mark || (mark.heard ?? 0) >= reply) return null;
  return `${body.replace(FINDING_MARK, "").trim()}\n\n${note}\n\n${encode("finding", { ...mark, heard: reply })}`;
}

/** Null when the comment is not one of ours, or already says so. */
export function markReproduced(body: string, note: string): string | null {
  const mark = decode("finding", FindingMark, body);
  if (!mark || mark.reproduced) return null;
  return `${body.replace(FINDING_MARK, "").trim()}\n\n${note}\n\n${encode("finding", { ...mark, reproduced: true })}`;
}

/** Findings that still stand. A fixed one may be reported again if it comes back. */
export function knownFindings(comments: Comment[], bot: string): KnownFinding[] {
  const out: KnownFinding[] = [];
  for (const c of comments) {
    const mark = c.author === bot ? decode("finding", FindingMark, c.body) : null;
    if (mark && !mark.fixed) {
      const { fp, fixed: _, reproduced: __, ...issue } = mark;
      const [, severity, title] = HEADING.exec(c.body) ?? [];
      out.push({
        ...issue,
        severity: issue.severity ?? SEVERITIES.find((s) => s === severity?.toLowerCase()),
        title: title ?? "",
        fingerprint: fp,
        commentId: c.id,
      });
    }
  }
  return out;
}

/** A finding that a person or the judge took back after a reply. */
export interface ClosedFinding {
  commentId: number;
  pullRequest: number;
  category: string;
  text: string;
}

export function mistakes(comments: Comment[], bot: string, pullRequest = 0): ClosedFinding[] {
  return comments.flatMap((c) => {
    const mark = c.author === bot ? decode("finding", FindingMark, c.body) : null;
    if (mark?.closed !== "rejected" && mark?.closed !== "withdrawn") return [];
    return [{ commentId: c.id, pullRequest: c.pullRequest ?? pullRequest, category: mark.category, text: mark.text }];
  });
}

/** What became of the comments so far. Acting on a comment says more about its worth than a reaction does. */
export interface Feedback {
  reported: number;
  fixed: number;
  /** Threads that a person closed without a fix that the review could see. */
  resolved: number;
  /** Closed by a reply: correct but not worth fixing, or wrong. */
  wontFix: number;
  rejected: number;
  /** Taken back, because a reply pointed at code that disproves it. */
  withdrawn: number;
  up: number;
  down: number;
}

export function feedbackOn(
  comments: Comment[],
  bot: string,
  settled: ReadonlySet<number>,
  replies: ReadonlyMap<number, Response>,
): Feedback {
  const out: Feedback = { reported: 0, fixed: 0, resolved: 0, wontFix: 0, rejected: 0, withdrawn: 0, up: 0, down: 0 };
  for (const c of comments) {
    const mark = c.author === bot ? decode("finding", FindingMark, c.body) : null;
    if (!mark) continue;
    out.reported++;
    const closed = mark.closed ?? replies.get(c.id)?.decision?.kind;
    if (mark.fixed) out.fixed++;
    else if (closed === "wont-fix") out.wontFix++;
    else if (closed) out[closed]++;
    else if (settled.has(c.id)) out.resolved++;
    out.up += c.reactions?.up ?? 0;
    out.down += c.reactions?.down ?? 0;
  }
  return out;
}

export const summaryMark = (state: SummaryState): string => encode("summary", state);

export interface PreviousSummary {
  id: number;
  state: SummaryState;
  body: string;
}

export function previousSummary(comments: Comment[], bot: string): PreviousSummary | null {
  for (const c of comments.toReversed()) {
    const state = c.author === bot ? decode("summary", SummaryMark, c.body) : null;
    if (state) return { id: c.id, state, body: c.body };
  }
  return null;
}
