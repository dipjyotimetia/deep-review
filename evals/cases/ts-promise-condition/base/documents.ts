import { mayDelete } from "./access";

const documents = new Map<string, string>();

export async function remove(userId: string, id: string): Promise<boolean> {
  if (!(await mayDelete(userId))) return false;
  return documents.delete(id);
}
