// Opens another program's SQLite file (Codex's index, Kiro's conversations)
// read-only, so an import can never change it. Kept here with the other
// bun:sqlite code, so the readers stay free of Bun's APIs.
import { Database } from "bun:sqlite";

export function* foreignRows(path: string, sql: string): Generator<Record<string, unknown>> {
  const db = new Database(path, { readonly: true });
  try {
    yield* db.query<Record<string, unknown>, []>(sql).iterate();
  } finally {
    db.close();
  }
}
