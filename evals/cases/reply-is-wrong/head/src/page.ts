import { averagePrice, type Line } from "./invoice";

export function renderAverage(lines: Line[]): string {
  return averagePrice(lines).toFixed(2);
}
