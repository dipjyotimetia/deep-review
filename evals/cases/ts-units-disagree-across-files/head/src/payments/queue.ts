/** Payments leave the queue here. */
interface Row {
  id: string;
  delaySeconds: number;
}

export async function refund(charge: (id: string) => Promise<void>, row: Row): Promise<void> {
  await charge(row.id);
}

export function dueAt(row: Row, now: number): number {
  return Math.round(now + row.delaySeconds * 1000);
}
