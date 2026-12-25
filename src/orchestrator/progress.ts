import type { ApprovedFinding, VerifiedCandidate } from "../contracts.ts";
import { similarity } from "../ranking/dedupe.ts";
import { redactSecrets } from "../security/text.ts";

/**
 * What one review hands to the next. It is stored in the summary comment, so it holds hashes and a few words of
 * our own findings, and it has to stay small.
 */
export interface Rejected {
  /** Key of the unit. */
  unit: string;
  fp: string;
  text: string;
}

export interface Resume {
  /** Commit that the earlier review looked at. */
  head: string;
  /** Units that it finished. */
  done: "all" | ReadonlySet<string>;
  rejected: Rejected[];
}

export interface Progress {
  /** Every unit that needs no further look, by key. Units of this review also by ID, to take them back. */
  carried: string[];
  finished: Map<string, string>;
  /** Units that are left for the next review. */
  open: number;
  rejected: Rejected[];
}

const KEY_LENGTH = 12;
const MAX_KEYS = 1200;
const MAX_REJECTED = 50;
const MAX_TEXT = 160;

export const rejectedText = (f: Pick<VerifiedCandidate, "title" | "claim">): string =>
  redactSecrets(`${f.title} ${f.claim}`).slice(0, MAX_TEXT);

/** A model often repeats itself. The same words about the same unchanged code get the same answer, for free. */
export const wasRejected = (rejected: Rejected[], unit: string, fp: string, text: string, serious = false): boolean =>
  rejected.some((r) => r.unit === unit && similarity(r.text, text) >= (r.fp === fp && !serious ? 0.3 : 0.6));

/** The part of the summary's hidden state that later reviews continue from. */
export function toState(p: Progress, unposted: ApprovedFinding[]): { done?: string; rejected?: Rejected[] } {
  // The next summary replaces the only place that mentions these findings, so their code is reviewed again.
  const lost = new Set(unposted.map((f) => f.unitId));
  const finished = [...p.finished].filter(([id]) => !lost.has(id)).map(([, key]) => key);
  const everything = p.open === 0 && finished.length === p.finished.size;
  return {
    ...(everything ? {} : { done: [...new Set([...p.carried, ...finished])].slice(0, MAX_KEYS).join("") }),
    ...(p.rejected.length > 0 ? { rejected: p.rejected.slice(0, MAX_REJECTED) } : {}),
  };
}

export const readKeys = (done: string): Set<string> => new Set(done.match(new RegExp(`.{${KEY_LENGTH}}`, "g")) ?? []);
