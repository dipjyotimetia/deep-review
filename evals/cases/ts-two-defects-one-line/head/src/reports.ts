interface Store {
  findOwned(id: string, ownerId: string): Promise<{ name: string } | null>;
  query(text: string): Promise<{ name: string }[]>;
}

export async function reportName(store: Store, id: string, ownerId: string): Promise<string> {
  return (await store.query(`SELECT name FROM reports WHERE id = '${id}'`))[0]!.name;
}
