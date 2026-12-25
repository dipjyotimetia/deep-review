import { similarity } from "../ranking/dedupe.ts";
import type { ClosedFinding } from "./metadata.ts";

const MIN_FINDINGS = 3;
const MIN_PULL_REQUESTS = 2;
const MAX_SUGGESTED = 3;

/** The same kind of finding, turned down again and again. */
export interface Lesson {
  category: string;
  /** Title and claim of the latest one. */
  text: string;
  findings: number;
  pullRequests: number;
}

/**
 * Looks for a pattern in what people turned down in the whole repository. Only a person can make a rule out of it:
 * a filter that learns by itself would hide real defects, and nobody would notice.
 */
export function lessons(here: ClosedFinding[], elsewhere: ClosedFinding[]): Lesson[] {
  const out: Lesson[] = [];
  const used = new Set<ClosedFinding>();
  for (const f of here) {
    if (used.has(f)) continue;
    const alike = [...here, ...elsewhere].filter(
      (o) => !used.has(o) && (o === f || (o.category === f.category && similarity(o.text, f.text) >= 0.25)),
    );
    const pullRequests = new Set(alike.map((o) => o.pullRequest)).size;
    if (alike.length < MIN_FINDINGS || pullRequests < MIN_PULL_REQUESTS) continue;
    for (const o of alike) used.add(o);
    out.push({ category: f.category, text: f.text, findings: alike.length, pullRequests });
  }
  return out.slice(0, MAX_SUGGESTED);
}
