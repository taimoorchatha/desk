import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClock } from "../../src/node/clock.ts";
import { nodeId } from "../../src/node/identity.ts";
import { adoptMachineKey } from "../../src/node/key.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, newestAt } from "../../src/store/events.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desk-key-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function open(home: string) {
  mkdirSync(home, { recursive: true });
  const db = openDb(join(home, "desk.db"));
  migrate(db, coreMigrations);
  return db;
}

// What serve.ts does at every start, closed again so the files can be copied.
async function start(home: string) {
  const db = open(home);
  const result = await adoptMachineKey(db, home);
  const id = nodeId(db);
  db.close();
  return { ...result, id };
}

function append(home: string, text: string) {
  const db = open(home);
  const event = appendEvent(db, nodeId(db), createClock(Date.now, newestAt(db) ?? undefined), { thread: "t1", type: "msg.user", data: { text } });
  db.close();
  return event;
}

function origins(home: string) {
  const db = open(home);
  const rows = db.query("SELECT origin, origin_seq AS seq FROM events ORDER BY cursor").all();
  db.close();
  return rows;
}

test("a fresh start writes the key once, readable by the owner only, and the id survives reopening", async () => {
  const home = join(dir, "a");
  const first = await start(home);
  expect(first.newIdentity).toBe(false);
  expect(first.publicKey).toHaveLength(43);
  const keyPath = join(home, "node", "key");
  expect(statSync(keyPath).mode & 0o777).toBe(0o600);
  expect(statSync(join(home, "node")).mode & 0o777).toBe(0o700);
  expect(readdirSync(join(home, "node"))).toEqual(["key"]);
  const bytes = readFileSync(keyPath);

  const second = await start(home);
  expect(second).toEqual(first);
  expect(readFileSync(keyPath)).toEqual(bytes);
});

test("a database from before the key keeps its id and gains the record, from a new key or the one beside it", async () => {
  const home = join(dir, "old");
  const db = open(home);
  const id = nodeId(db);
  db.close();
  const adopted = await start(home);
  expect(adopted).toMatchObject({ id, newIdentity: false });

  const besideKey = join(dir, "beside");
  const old = open(besideKey);
  const oldId = nodeId(old);
  old.close();
  mkdirSync(join(besideKey, "node"));
  copyFileSync(join(home, "node", "key"), join(besideKey, "node", "key"));
  expect(await start(besideKey)).toEqual({ id: oldId, publicKey: adopted.publicKey, newIdentity: false });
});

test("a database copied without its key takes a new id, and its new events start at 1", async () => {
  const home = join(dir, "a");
  const original = await start(home);
  append(home, "one");
  append(home, "two");

  const copy = join(dir, "copy");
  mkdirSync(copy);
  copyFileSync(join(home, "desk.db"), join(copy, "desk.db"));
  const copied = await start(copy);
  expect(copied.newIdentity).toBe(true);
  expect(copied.id).not.toBe(original.id);
  expect(copied.publicKey).not.toBe(original.publicKey);

  const next = append(copy, "three");
  expect(next).toMatchObject({ origin: copied.id, originSeq: 1 });
  expect(origins(copy)).toEqual([
    { origin: original.id, seq: 1 },
    { origin: original.id, seq: 2 },
    { origin: copied.id, seq: 1 },
  ]);
  expect(await start(copy)).toEqual({ ...copied, newIdentity: false });
});

test("a database copied next to another desk's key takes a new id and records that key", async () => {
  const home = join(dir, "a");
  const other = join(dir, "b");
  const original = await start(home);
  const otherDesk = await start(other);
  copyFileSync(join(home, "desk.db"), join(other, "desk.db"));

  const copied = await start(other);
  expect(copied.newIdentity).toBe(true);
  expect(copied.publicKey).toBe(otherDesk.publicKey);
  expect([original.id, otherDesk.id]).not.toContain(copied.id);
});

test("a key file that can't be parsed stops the start with a way out", async () => {
  const home = join(dir, "a");
  mkdirSync(join(home, "node"), { recursive: true });
  const keyPath = join(home, "node", "key");
  writeFileSync(keyPath, "not a key");
  const db = open(home);
  const id = nodeId(db);
  await expect(adoptMachineKey(db, home)).rejects.toThrow(`the machine key at ${keyPath} can't be read; move it aside to give this desk a new identity`);
  expect(nodeId(db)).toBe(id);
  db.close();
});

test("the private key appears nowhere in desk.db", async () => {
  const home = join(dir, "a");
  await start(home);
  await start(home);
  const key = readFileSync(join(home, "node", "key"));
  const pkcs8Header = 16;
  const secret = key.subarray(pkcs8Header);
  expect(secret).toHaveLength(32);

  const files = ["desk.db", "desk.db-wal"].map((name) => join(home, name)).filter(existsSync);
  for (const file of files) {
    const bytes = readFileSync(file);
    expect(bytes.indexOf(secret)).toBe(-1);
    expect(bytes.indexOf(secret.toString("base64url"))).toBe(-1);
    expect(bytes.indexOf(secret.toString("base64").slice(0, 40))).toBe(-1);
  }
});

test("a copy of desk.db alone, taken while the desk runs, carries the record and takes a new id", async () => {
  const home = join(dir, "running");
  const old = open(home);
  const id = nodeId(old);
  old.close();

  const running = open(home);
  await adoptMachineKey(running, home);
  const copy = join(dir, "copy");
  mkdirSync(copy);
  copyFileSync(join(home, "desk.db"), join(copy, "desk.db"));
  running.close();

  const copied = await start(copy);
  expect(copied.newIdentity).toBe(true);
  expect(copied.id).not.toBe(id);
});

// Two desks started at once on one home, each in its own process as serve.ts would be.
test("desks starting together on one home agree on one key, and a restart keeps the id", async () => {
  const home = join(dir, "race");
  const old = open(home);
  const id = nodeId(old);
  old.close();

  const src = join(import.meta.dir, "../../src");
  // Not openDb: it sets journal_mode before busy_timeout, so a start racing
  // another's open can fail there, before the key code this test is about.
  const script = `
    import { Database } from "bun:sqlite";
    import { adoptMachineKey } from "${src}/node/key.ts";
    const db = new Database("${join(home, "desk.db")}");
    db.run("PRAGMA busy_timeout = 5000");
    await adoptMachineKey(db, "${home}");
  `;
  const starters = Array.from({ length: 4 }, () => Bun.spawn(["bun", "--no-env-file", "-e", script], { stderr: "pipe" }));
  const codes = await Promise.all(starters.map((starter) => starter.exited));
  const errors = await Promise.all(starters.map((starter) => new Response(starter.stderr).text()));
  expect(errors.join("")).toBe("");
  expect(codes).toEqual([0, 0, 0, 0]);
  expect(readdirSync(join(home, "node"))).toEqual(["key"]);
  expect(await start(home)).toMatchObject({ id, newIdentity: false });
});
