export async function mayDelete(userId: string): Promise<boolean> {
  return userId.startsWith("admin-");
}
