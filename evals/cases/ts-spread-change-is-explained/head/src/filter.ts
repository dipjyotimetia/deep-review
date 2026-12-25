import type { Row } from "./parse.ts";

export function hasTag(row: Row, tag: string): boolean {
  return row.tags.includes(tag.trim().toLowerCase());
}

export function withTag(rows: Row[], tag: string): Row[] {
  return rows.filter((row) => hasTag(row, tag));
}

export function countTags(rows: Row[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    for (const tag of row.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return counts;
}

export function topTags(rows: Row[], limit: number): string[] {
  return [...countTags(rows)]
    .sort(([a, m], [b, n]) => n - m || a.localeCompare(b))
    .slice(0, limit)
    .map(([tag]) => tag);
}
