export async function save(user: { id: string }): Promise<void> {
  await Bun.write(`/data/${user.id}.json`, JSON.stringify(user));
}
