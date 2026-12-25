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
});

const SummaryMark = z.object({
  run: z.string(),
  head: z.string().regex(/^[0-9a-f]{40,64}$/),
  mergeBase: z.string(),
  config: z.string(),
  engine: z.string(),
  complete: z.boolean(),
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

export type KnownFinding = Issue & { fingerprint: string };

export const findingMark = (f: ApprovedFinding): string =>
  encode("finding", {
    fp: f.fingerprint,
    path: f.anchor.path,
    line: f.anchor.line,
    side: f.anchor.side,
    symbol: f.symbol,
    category: f.category,
    text: `${f.title} ${f.claim} ${f.rootCause}`.slice(0, 1500),
  });

export function knownFindings(comments: Comment[], bot: string): KnownFinding[] {
  const out: KnownFinding[] = [];
  for (const c of comments) {
    const mark = c.author === bot ? decode("finding", FindingMark, c.body) : null;
    if (mark) {
      const { fp, ...issue } = mark;
      out.push({ ...issue, fingerprint: fp });
    }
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
