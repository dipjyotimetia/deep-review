import { save } from "./save";

export async function importUsers(users: { id: string }[]): Promise<number> {
  users.forEach(async (user) => {
    await save(user);
  });
  return users.length;
}
