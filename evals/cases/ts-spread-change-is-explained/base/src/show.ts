import type { Row } from "./parse.ts";

export function showRow(row: Row): string {
  return `${row.name} (${row.city})`;
}
