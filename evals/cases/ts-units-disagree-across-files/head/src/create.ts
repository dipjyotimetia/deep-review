export interface Job {
  id: string;
  delaySeconds: number;
}

export async function createJob(db: { insert(job: Job): Promise<void> }, id: string): Promise<void> {
  await db.insert({ id, delaySeconds: 30_000 });
}
