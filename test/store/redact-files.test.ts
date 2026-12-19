// Redaction must leave no copy of the secret in the bytes on disk, not only in
// the rows desk reads back (docs/spec/tonight.md, EH).
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";

const clock = createClock();
const SECRET = "sk-test-on-disk-4f9a";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desk-redact-files-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const fileHolds = (path: string, text: string) => readFileSync(path).includes(Buffer.from(text));

test("openDb turns on secure_delete", () => {
  const db = openDb(join(dir, "desk.db"));
  expect(db.query("PRAGMA secure_delete").get()).toEqual({ secure_delete: 1 });
});

// Closing the last connection checkpoints the WAL into desk.db. A long message
// spills into overflow pages, which the redaction frees: secure_delete's
// default "fast" mode leaves freed pages as they were, secret and all.
test("a redacted secret is not left in the freed pages of desk.db", () => {
  const path = join(dir, "desk.db");
  const db = openDb(path);
  migrate(db, coreMigrations);
  const message = appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: `my key is ${SECRET} `.repeat(500), clientId: "c1" } });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "after", clientId: "c2" } });
  redact(db, "node-a", clock, message, "leaked key");
  db.close();

  expect(fileHolds(path, "[redacted]")).toBe(true);
  expect(fileHolds(path, SECRET)).toBe(false);
});

const extraMigration = { id: "test-001-extra", sql: "CREATE TABLE extra (id TEXT)" };

// While desk runs, nothing closes the connection: the WAL keeps the frames the
// secret was written in, and the pre-migration backup is a second copy.
test("a redacted secret leaves desk.db-wal and desk.db.backup while desk runs", () => {
  const path = join(dir, "desk.db");
  const db = openDb(path);
  migrate(db, coreMigrations);
  const message = appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: `my key is ${SECRET}`, clientId: "c1" } });
  migrate(db, [...coreMigrations, extraMigration], `${path}.backup`);
  expect(fileHolds(`${path}.backup`, SECRET)).toBe(true);

  redact(db, "node-a", clock, message, "leaked key");

  expect(fileHolds(path, SECRET)).toBe(false);
  expect(fileHolds(`${path}-wal`, SECRET)).toBe(false);
  expect(fileHolds(`${path}.backup`, SECRET)).toBe(false);
  expect(fileHolds(`${path}.backup`, "[redacted]")).toBe(true);
  db.close();
});

// Another program reading desk.db (a DB browser, Litestream) blocks the
// checkpoint that empties the WAL. Waiting for it would freeze every tab.
test("a reader holding desk.db open delays emptying the WAL, with a warning and no stall", async () => {
  const path = join(dir, "desk.db");
  const db = openDb(path);
  migrate(db, coreMigrations);
  const message = appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: `my key is ${SECRET}`, clientId: "c1" } });
  const reader = new Database(path);
  reader.run("BEGIN");
  reader.query("SELECT count(*) FROM events").get();
  const warn = spyOn(console, "warn").mockImplementation(() => {});

  const started = performance.now();
  redact(db, "node-a", clock, message, "leaked key");

  expect(performance.now() - started).toBeLessThan(1000);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]![0])).toContain(`${path}-wal`);
  expect(fileHolds(`${path}-wal`, SECRET)).toBe(true);

  reader.run("COMMIT");
  reader.close();
  await Bun.sleep(1500);
  expect(fileHolds(`${path}-wal`, SECRET)).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
  db.close();
});

test("a backup from before the target was written is left as it was", () => {
  const path = join(dir, "desk.db");
  const db = openDb(path);
  migrate(db, coreMigrations);
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "hello", clientId: "c0" } });
  migrate(db, [...coreMigrations, extraMigration], `${path}.backup`);
  const before = readFileSync(`${path}.backup`);
  const message = appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: SECRET, clientId: "c1" } });
  const warn = spyOn(console, "warn").mockImplementation(() => {});

  redact(db, "node-a", clock, message, "leaked key");

  expect(warn).not.toHaveBeenCalled();
  expect(readFileSync(`${path}.backup`)).toEqual(before);
  warn.mockRestore();
  db.close();
});

// A desk's first start takes its backup before any table but `migrations`
// exists, so that backup can hold no event and is no reason for a warning.
test("a backup with no events table is left as it was, with no warning", () => {
  const path = join(dir, "desk.db");
  const db = openDb(path);
  migrate(db, coreMigrations, `${path}.backup`);
  const before = readFileSync(`${path}.backup`);
  const message = appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: SECRET, clientId: "c1" } });
  const warn = spyOn(console, "warn").mockImplementation(() => {});

  redact(db, "node-a", clock, message, "leaked key");

  expect(warn).not.toHaveBeenCalled();
  expect(readFileSync(`${path}.backup`)).toEqual(before);
  warn.mockRestore();
  db.close();
});

test("a backup that can't be rewritten is kept, with a warning naming it", () => {
  const path = join(dir, "desk.db");
  const db = openDb(path);
  migrate(db, coreMigrations);
  writeFileSync(`${path}.backup`, "not a database");
  const message = appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: SECRET, clientId: "c1" } });
  const warn = spyOn(console, "warn").mockImplementation(() => {});

  const redaction = redact(db, "node-a", clock, message, "leaked key")[0]!;

  expect(redaction.type).toBe("event.redacted");
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]![0])).toContain(`${path}.backup`);
  expect(readFileSync(`${path}.backup`, "utf8")).toBe("not a database");
  warn.mockRestore();
  db.close();
});
