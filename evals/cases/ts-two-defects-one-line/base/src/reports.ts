interface Store {
  findOwned(id: string, ownerId: string): Promise<{ name: string } | null>;
  query(text: string): Promise<{ name: string }[]>;
}

export async function reportName(store: Store, id: string, ownerId: string): Promise<string> {
  const report = await store.findOwned(id, ownerId);
  return report ? report.name : "unknown";
}
