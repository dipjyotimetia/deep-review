/** Payments leave the queue here. */
interface Row {
  id: string;
  delaySeconds: number;
}

export function dueAt(row: Row, now: number): number {
  return now + row.delaySeconds * 1000;
}
