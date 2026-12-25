import type { Row } from "./parse.ts";

export function showTags(tags: string[]): string {
  if (tags.length === 0) return "";
  return ` [${tags.join(", ")}]`;
}

export function showRow(row: Row): string {
  return `${row.name} (${row.city})${showTags(row.tags)}`;
}
