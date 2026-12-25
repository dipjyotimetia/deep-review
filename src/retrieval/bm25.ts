import { terms } from "../analysis/identifiers.ts";

const K1 = 1.2;
const B = 0.75;

/** BM25 over the small set of chunks that exact search already found. Scores are scaled to 0..1. */
export function bm25(query: string, documents: string[]): number[] {
  const docs = documents.map((d) => {
    const counts = new Map<string, number>();
    const all = terms(d);
    for (const t of all) counts.set(t, (counts.get(t) ?? 0) + 1);
    return { counts, length: all.length };
  });
  const average = docs.reduce((n, d) => n + d.length, 0) / Math.max(1, docs.length) || 1;
  const queryTerms = [...new Set(terms(query))];
  const scores = docs.map(() => 0);
  for (const term of queryTerms) {
    const containing = docs.filter((d) => d.counts.has(term)).length;
    if (containing === 0) continue;
    const idf = Math.log(1 + (docs.length - containing + 0.5) / (containing + 0.5));
    docs.forEach((d, i) => {
      const tf = d.counts.get(term) ?? 0;
      scores[i]! += (idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * d.length) / average));
    });
  }
  const top = Math.max(...scores, 0);
  return top === 0 ? scores : scores.map((s) => s / top);
}
