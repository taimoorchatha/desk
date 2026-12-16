import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDb, type Migration } from "../../src/store/db.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desk-db-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const tableNames = (db: ReturnType<typeof openDb>) =>
  db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);

const twoTables: Migration[] = [
  { id: "t-001-a", sql: "CREATE TABLE a (x INTEGER); CREATE TABLE a2 (x INTEGER);" },
  { id: "t-002-b", sql: "CREATE TABLE b (y TEXT)" },
];

test("openDb turns on WAL, busy_timeout and foreign keys", () => {
  const db = openDb(join(dir, "desk.db"));
  expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
  expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
});

test("migrations apply once, in order", () => {
  const db = openDb(join(dir, "desk.db"));
  expect(migrate(db, twoTables)).toEqual(["t-001-a", "t-002-b"]);
  expect(migrate(db, twoTables)).toEqual([]);
  expect(tableNames(db)).toEqual(["a", "a2", "b", "migrations"]);

  const more = [...twoTables, { id: "t-003-c", sql: "CREATE TABLE c (z INTEGER)" }];
  expect(migrate(db, more)).toEqual(["t-003-c"]);
});

test("applied migrations survive reopening the file", () => {
  const path = join(dir, "desk.db");
  migrate(openDb(path), twoTables);
  expect(migrate(openDb(path), twoTables)).toEqual([]);
});

test("a failing migration rolls back and is not recorded", () => {
  const db = openDb(join(dir, "desk.db"));
  const broken: Migration[] = [
    twoTables[0]!,
    { id: "t-002-broken", sql: "CREATE TABLE half (x INTEGER); INSERT INTO missing VALUES (1);" },
  ];
  expect(() => migrate(db, broken)).toThrow();
  expect(tableNames(db)).toEqual(["a", "a2", "migrations"]);
  const recorded = db.query<{ id: string }, []>("SELECT id FROM migrations").all();
  expect(recorded).toEqual([{ id: "t-001-a" }]);
});

test("a backup is written before pending migrations run", () => {
  const db = openDb(join(dir, "desk.db"));
  migrate(db, twoTables.slice(0, 1));
  const backupPath = join(dir, "backup.db");
  migrate(db, twoTables, backupPath);

  expect(existsSync(backupPath)).toBe(true);
  const backup = openDb(backupPath);
  expect(tableNames(backup)).toEqual(["a", "a2", "migrations"]);
});

test("an existing backup is replaced, and none is made with nothing pending", () => {
  const db = openDb(join(dir, "desk.db"));
  const backupPath = join(dir, "backup.db");
  writeFileSync(backupPath, "stale");
  migrate(db, twoTables, backupPath);
  expect(tableNames(openDb(backupPath))).toEqual(["migrations"]);

  rmSync(backupPath);
  migrate(db, twoTables, backupPath);
  expect(existsSync(backupPath)).toBe(false);
});
