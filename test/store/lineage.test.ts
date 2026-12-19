import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, listThreads, rebuildProjections } from "../../src/store/events.ts";
import { ancestors, childId, descendants } from "../../src/store/lineage.ts";
import type { BranchPoint, ChildOf } from "../../src/types.ts";

let db: Database;
const clock = createClock(() => Date.now());
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function created(thread: string, extra: { branch?: BranchPoint; parent?: ChildOf } = {}) {
  const data = { title: thread, model: "m", effort: "high", system: "", ...extra };
  appendEvent(db, "node-a", clock, { thread, type: "thread.created", data });
}
const branchOf = (chat: string): BranchPoint => ({ chat, from: chat, after: null, through: "x", how: "after" });

// a ─ c (owner's child) ─ cb (a branch of c) ─ g (a model's child of the branch)
// a ─ ab (a branch of a) ─ d (a child of the branch)
function family() {
  created("a");
  created("c", { parent: { thread: "a", by: "owner", depth: 1 } });
  created("cb", { branch: branchOf("c") });
  created("g", { parent: { thread: "cb", by: "model", call: "call-1", execution: "e-1", depth: 2, budget: 500_000 } });
  created("ab", { branch: branchOf("a") });
  created("d", { parent: { thread: "ab", by: "owner", depth: 1 } });
}

const rows = () => db.query("SELECT id, parent, parent_by, depth, root FROM threads ORDER BY id").all();

test("each thread's parent, depth and root: a branch sits where its chat sits", () => {
  family();
  expect(rows()).toEqual([
    { id: "a", parent: null, parent_by: null, depth: 0, root: "a" },
    { id: "ab", parent: null, parent_by: null, depth: 0, root: "a" },
    { id: "c", parent: "a", parent_by: "owner", depth: 1, root: "a" },
    { id: "cb", parent: null, parent_by: null, depth: 1, root: "a" },
    { id: "d", parent: "ab", parent_by: "owner", depth: 1, root: "a" },
    { id: "g", parent: "cb", parent_by: "model", depth: 2, root: "a" },
  ]);
});

test("ancestors climb through branches to the top-level chat, nearest first", () => {
  family();
  expect(ancestors(db, "g")).toEqual(["cb", "a"]);
  expect(ancestors(db, "cb")).toEqual(["a"]);
  expect(ancestors(db, "d")).toEqual(["ab"]);
  expect(ancestors(db, "a")).toEqual([]);
});

test("descendants hold children, theirs and their branches, never the thread's own branches", () => {
  family();
  expect(descendants(db, "a").sort()).toEqual(["c", "cb", "g"]);
  expect(descendants(db, "cb")).toEqual(["g"]);
  expect(descendants(db, "c")).toEqual([]);
  expect(descendants(db, "ab")).toEqual(["d"]);
  expect(descendants(db, "g")).toEqual([]);
});

test("only a child's summary carries its parent, who started it and its depth", () => {
  family();
  const byId = new Map(listThreads(db).map((summary) => [summary.id, summary]));
  expect(byId.get("g")).toMatchObject({ parent: "cb", childBy: "model", depth: 2 });
  expect(byId.get("c")).toMatchObject({ parent: "a", childBy: "owner", depth: 1 });
  for (const id of ["a", "ab", "cb"]) expect(Object.keys(byId.get(id)!)).not.toContain("parent");
  expect(Object.keys(byId.get("cb")!)).not.toContain("depth");
});

test("the lineage columns rebuilt from the log equal the live ones", () => {
  family();
  const live = rows();
  db.run("UPDATE threads SET parent = 'stale', parent_by = 'stale', depth = 9, root = 'stale'");
  rebuildProjections(db);
  expect(rows()).toEqual(live);
});

test("a desk from before child chats gets each thread as the root of its own chat's family", () => {
  db = openDb(":memory:");
  migrate(db, coreMigrations.filter((migration) => migration.id !== "core-010-children"));
  db.run("INSERT INTO threads (id, title, model, updated_at, chat) VALUES ('a', 'a', 'm', 'x', 'a'), ('ab', 'ab', 'm', 'x', 'a')");
  migrate(db, coreMigrations);
  expect(rows()).toEqual([
    { id: "a", parent: null, parent_by: null, depth: 0, root: "a" },
    { id: "ab", parent: null, parent_by: null, depth: 0, root: "a" },
  ]);
});

test("a child's id is a version 8 UUID fixed by its parent, execution and call", () => {
  const id = childId("parent", "exec", "call-1");
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(childId("parent", "exec", "call-1")).toBe(id);
  expect(childId("parent", "exec", "call-2")).not.toBe(id);
  expect(childId("parent", "exe", "ccall-1")).not.toBe(id);
});
