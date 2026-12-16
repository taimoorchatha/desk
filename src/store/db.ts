import { Database } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";

export type Migration = { id: string; sql: string }; // id like "core-001-events"

export function openDb(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA foreign_keys = ON");
  // A redaction must not leave the secret in freed pages. The default "fast"
  // mode zeroes freed space inside a page but not whole freed pages.
  db.run("PRAGMA secure_delete = ON");
  return db;
}

// Applies pending migrations in array order, each in its own transaction, and
// returns the ids applied. A failing migration throws; earlier ones stay applied.
export function migrate(db: Database, migrations: Migration[], backupPath?: string): string[] {
  db.run("CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const appliedRows = db.query<{ id: string }, []>("SELECT id FROM migrations").all();
  const applied = new Set(appliedRows.map((row) => row.id));
  const pending = migrations.filter((m) => !applied.has(m.id));
  if (pending.length === 0) return [];

  if (backupPath) {
    // VACUUM INTO refuses to overwrite, and the newest pre-migration copy is the one worth keeping.
    if (existsSync(backupPath)) rmSync(backupPath);
    db.run("VACUUM INTO ?", [backupPath]);
  }

  const record = db.query("INSERT INTO migrations (id, applied_at) VALUES (?, ?)");
  for (const migration of pending) {
    db.transaction(() => {
      db.run(migration.sql);
      record.run(migration.id, new Date().toISOString());
    })();
  }
  return pending.map((m) => m.id);
}
