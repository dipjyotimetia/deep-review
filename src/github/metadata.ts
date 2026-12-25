import * as z from "zod/v4";
import { CATEGORIES, type ApprovedFinding } from "../contracts.ts";
import type { Issue } from "../ranking/dedupe.ts";
import type { Comment } from "./port.ts";

/**
 * Review state lives in hidden HTML comments on the bot's own comments, so there is no database.
 * Anyone can type such a marker, so it only counts when the bot account wrote the comment.
 */
const FindingMark = z.object({
  fp: z.string().regex(/^[0-9a-f]{32}$/),
  path: z.string(),
  line: z.number(),
  side: z.enum(["LEFT", "RIGHT"]),
  symbol: z.string(),
  category: z.enum(CATEGORIES),
  text: z.string(),
  /** Commit that the finding was verified against. */
  head: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
  /** Commit in which a later review found it fixed. */
  fixed: z.string().optional(),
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
  /** Verified findings that only this summary mentions. The next summary replaces it, so they have to be found again. */
  unposted: z.number().optional(),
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
  fingerprint: string;
  commentId: number;
  head?: string | undefined;
}

export const findingMark = (f: ApprovedFinding, head: string): string =>
  encode("finding", {
    fp: f.fingerprint,
    path: f.anchor.path,
    line: f.anchor.line,
    side: f.anchor.side,
    symbol: f.symbol,
    category: f.category,
    text: `${f.title} ${f.claim} ${f.rootCause}`.slice(0, 1500),
    head,
  });

const FINDING_MARK = /<!-- deep-review:finding:v1 [A-Za-z0-9_-]+ -->\s*$/;

/** Keeps the original comment readable below the note. Null when the comment is not one of ours. */
export function markFixed(body: string, note: string, commit: string): string | null {
  const mark = decode("finding", FindingMark, body);
  if (!mark) return null;
  return `${note}\n\n<details><summary>Original finding</summary>\n\n${body.replace(FINDING_MARK, "").trim()}\n\n</details>\n\n${encode("finding", { ...mark, fixed: commit })}`;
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
      out.push({ ...issue, fingerprint: fp, commentId: c.id });
    }
  }
  return out;
}

/** What became of the comments so far. Acting on a comment says more about its worth than a reaction does. */
export interface Feedback {
  reported: number;
  fixed: number;
  /** Threads that a person closed without a fix that the review could see. */
  resolved: number;
  up: number;
  down: number;
}

export function feedbackOn(comments: Comment[], bot: string, settled: ReadonlySet<number>): Feedback {
  const out: Feedback = { reported: 0, fixed: 0, resolved: 0, up: 0, down: 0 };
  for (const c of comments) {
    const mark = c.author === bot ? decode("finding", FindingMark, c.body) : null;
    if (!mark) continue;
    out.reported++;
    if (mark.fixed) out.fixed++;
    else if (settled.has(c.id)) out.resolved++;
    out.up += c.reactions?.up ?? 0;
    out.down += c.reactions?.down ?? 0;
  }
  return out;
}

export const summaryMark = (state: SummaryState): string => encode("summary", state);

export function previousSummary(comments: Comment[], bot: string): { id: number; state: SummaryState } | null {
  for (const c of comments.toReversed()) {
    const state = c.author === bot ? decode("summary", SummaryMark, c.body) : null;
    if (state) return { id: c.id, state };
  }
  return null;
}
