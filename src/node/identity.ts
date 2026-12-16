import type { Database } from "bun:sqlite";

// The node table holds at most one row: the CHECK pins its key to 1, so a second
// caller's INSERT OR IGNORE keeps the first id instead of minting another.
export function nodeId(db: Database): string {
  db.run("CREATE TABLE IF NOT EXISTS node (one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL)");
  db.run("INSERT OR IGNORE INTO node (one, id) VALUES (1, ?)", [crypto.randomUUID()]);
  const row = db.query<{ id: string }, []>("SELECT id FROM node").get();
  return row!.id;
}
