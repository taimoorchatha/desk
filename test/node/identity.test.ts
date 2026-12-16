import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeId } from "../../src/node/identity.ts";
import { openDb } from "../../src/store/db.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desk-node-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("the node id is a UUID, created once and kept across reopening", () => {
  const path = join(dir, "desk.db");
  const first = nodeId(openDb(path));
  expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  const db = openDb(path);
  expect(nodeId(db)).toBe(first);
  expect(nodeId(db)).toBe(first);
  expect(db.query("SELECT COUNT(*) AS n FROM node").get()).toEqual({ n: 1 });
});

test("separate databases get separate node ids", () => {
  const a = nodeId(openDb(join(dir, "a.db")));
  const b = nodeId(openDb(join(dir, "b.db")));
  expect(a).not.toBe(b);
});
