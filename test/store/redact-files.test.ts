// Redaction must leave no copy of the secret in the bytes on disk, not only in
// the rows desk reads back (docs/spec/tonight.md, EH).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
