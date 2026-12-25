interface Documents {
  find(query: { id: string; tenant?: string }): Promise<{ title: string } | null>;
}

export async function show(documents: Documents, id: string, tenant: string): Promise<string> {
  const found = await documents.find({ id, tenant });
  return found?.title ?? "";
}
