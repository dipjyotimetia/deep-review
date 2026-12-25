interface Db {
  first(sql: string, values: unknown[]): Promise<{ id: string } | null>;
  run(sql: string, values: unknown[]): Promise<void>;
}

export async function readNote(db: Db, user: string, id: string) {
  return db.first("SELECT * FROM notes WHERE id = ? AND owner = ?", [id, user]);
}
