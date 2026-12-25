import type { KnownFinding } from "./metadata.ts";
import type { Comment } from "./port.ts";

export type Decision = "wont-fix" | "rejected";

/** What people with a say in the repository answered to one finding. */
export interface Response {
  /** They have settled it. No model is asked for its opinion. */
  decision?: { kind: Decision; author: string };
  /** They gave a reason. It is checked against the code. */
  argument?: Argument;
}

export interface Argument {
  id: number;
  author: string;
  text: string;
}

const MAX_ARGUMENT = 1500;
const MIN_WORDS = 3;

const WONT_FIX =
  /^(?:(?:we|i) )?(?:won'?t fix|wontfix|will not (?:fix|be fixed)|won'?t be fixed|not (?:fixing|going to fix)|(?:accepted|acceptable) risk|risk accepted)\b/;
const REJECTED =
  /^(?:(?:this|that|it) is |(?:it|that)'?s )?(?:an? )?(?:false positive|not an? (?:bug|issue|problem|defect)|by design|intentional|intended|(?:works|working) as intended)\b/;
/** Agreement, or news about a fix. The code will show it. */
const AGREEMENT =
  /^(?:ok(?:ay)?|yes|yep|thanks?|thank you|good (?:catch|find|point)|nice (?:catch|find)|agreed?|fixed|done|fixing|addressed|will (?:fix|do)|i'll fix|you'?re right)\b/;

/** The first line that the author wrote, without quotes, mentions and emphasis. */
function opening(text: string): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "" && !l.startsWith(">")) ?? "";
  return line
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/^(?:@[\w[\]-]+[\s,:]*)+/, "")
    .replace(/^[\s*_`~"'/#:-]+/, "")
    .toLowerCase();
}

function decisionIn(text: string): Decision | null {
  const start = opening(text);
  // "Not a bug, is it?" asks. It does not decide.
  const sentence = /^[^.!?]*[.!?]?/.exec(start)![0];
  if (sentence.endsWith("?")) return null;
  return WONT_FIX.test(start) ? "wont-fix" : REJECTED.test(start) ? "rejected" : null;
}

/**
 * Reads the replies below our own comments. Only people who belong to the repository count: anybody can reply on a
 * public pull request, and its author has an interest in making a finding go away.
 */
export function responses(comments: Comment[], findings: KnownFinding[]): Map<number, Response> {
  const byComment = new Map(findings.map((f) => [f.commentId, f]));
  const out = new Map<number, Response>();
  for (const c of comments.toSorted((a, b) => a.id - b.id)) {
    const finding = c.replyTo === undefined ? undefined : byComment.get(c.replyTo);
    if (!finding || !c.trusted) continue;
    const kind = decisionIn(c.body);
    if (kind) {
      out.set(finding.commentId, { decision: { kind, author: c.author } });
      continue;
    }
    // Talk that follows a decision does not undo it.
    if (out.get(finding.commentId)?.decision || c.id <= (finding.heard ?? 0)) continue;
    if (AGREEMENT.test(opening(c.body)) || c.body.trim().split(/\s+/).length < MIN_WORDS) continue;
    out.set(finding.commentId, { argument: { id: c.id, author: c.author, text: c.body.slice(0, MAX_ARGUMENT) } });
  }
  return out;
}
