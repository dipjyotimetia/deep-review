import { terms } from "../analysis/identifiers.ts";
import type { Category, Side } from "../contracts.ts";
import { sha256 } from "../security/hash.ts";

/** The part of a finding that says what it is about. Published comments carry the same fields. */
export interface Issue {
  path: string;
  line: number;
  side: Side;
  symbol: string;
  category: Category;
  text: string;
  /** Only for credentials: which line it is about. Two keys next to each other are described in the same words. */
  exact?: string | undefined;
}

const NOISE = new Set(
  "this that with from when then than have been will would could does into only also code change changed changes because without which there their value function method call calls called".split(
    " ",
  ),
);

const termSet = (text: string): Set<string> => new Set(terms(text).filter((t) => t.length > 3 && !NOISE.has(t)));

export function similarity(a: string, b: string): number {
  const x = termSet(a);
  const y = termSet(b);
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const t of x) if (y.has(t)) shared++;
  return shared / (x.size + y.size - shared);
}

/** Whether two findings describe one root cause. */
export function sameIssue(a: Issue, b: Issue): boolean {
  if (a.exact && b.exact) return a.exact === b.exact;
  const alike = similarity(a.text, b.text);
  if (a.path !== b.path) return a.category === b.category && alike >= 0.6;
  const distance = a.side === b.side ? Math.abs(a.line - b.line) : Number.POSITIVE_INFINITY;
  const sameSymbol = a.symbol !== "" && a.symbol === b.symbol;
  // One line can have two defects, so the place alone proves nothing. What the words leave open is up to the judge.
  if (distance === 0) return alike >= (a.category === b.category ? 0.1 : 0.15);
  if (distance <= 3 && a.category === b.category) return alike >= 0.15;
  return (sameSymbol || distance <= 10) && alike >= 0.3;
}

/** The same line, but words that may or may not mean the same defect. */
export const sameSpot = (a: Issue, b: Issue): boolean => a.path === b.path && a.side === b.side && a.line === b.line;

/** Input order matters: the first member of a cluster represents it. */
export function cluster<T>(items: T[], issue: (item: T) => Issue): T[][] {
  const clusters: T[][] = [];
  for (const item of items) {
    // Compared with the representative only. Chaining would merge unrelated findings through a middle one.
    const home = clusters.find((c) => sameIssue(issue(c[0]!), issue(item)));
    if (home) home.push(item);
    else clusters.push([item]);
  }
  return clusters;
}

/**
 * Stays the same when lines move and when a model words the finding differently.
 * The root cause is represented by the anchored source line, not by prose.
 */
export function fingerprint(f: {
  origin: string;
  category: Category;
  path: string;
  symbol: string;
  anchorText: string;
}): string {
  const rule = f.origin === "llm" ? f.category : f.origin;
  return sha256([rule, f.path, f.symbol, f.anchorText.replace(/\s+/g, "")].join("\0")).slice(0, 32);
}

/** For a second defect on a line that already has one with this fingerprint. */
export const nextFingerprint = (taken: string, text: string): string => sha256([taken, text].join("\0")).slice(0, 32);
