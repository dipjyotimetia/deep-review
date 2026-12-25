import { averagePrice, type Line } from "./invoice";

export function renderAverage(lines: Line[]): string {
  if (lines.length === 0) return "n/a";
  return averagePrice(lines).toFixed(2);
}
