// Where a thread works now: the pure folds the page uses, and the threads
// row the server reads, which must always agree with them.
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, listThreads, threadEvents, threadWorkspace } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";
import { currentWorkspace, sinceWorkspaceChange } from "../../src/workspace/current.ts";

const clock = createClock();
let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function append(thread: string, type: string, data: unknown) {
  return appendEvent(db, "node-a", clock, { thread, type, data });
}
function create(thread: string, workspace?: string) {
  const data: EventData["thread.created"] = { title: thread, model: "m", effort: "medium", system: "s" };
  if (workspace) data.workspace = workspace;
  return append(thread, "thread.created", data);
}
function move(thread: string, previous: string, workspace: string) {
  return append(thread, "thread.workspace_changed", { workspace, previous, by: "owner" });
}
const rule = (match: string) => ({ rule: { tool: "run_command", match, effect: "allow" } });

test("a thread works in the folder it was created in until a move says otherwise", () => {
  create("t1", "/w1");
  expect(currentWorkspace(threadEvents(db, "t1"))).toBe("/w1");
  move("t1", "/w1", "/w2");
  move("t1", "/w2", "/w3");
  expect(currentWorkspace(threadEvents(db, "t1"))).toBe("/w3");
  create("old");
  expect(currentWorkspace(threadEvents(db, "old"))).toBeUndefined();
});

test("the events since the latest move are all of them when the thread never moved", () => {
  create("t1", "/w1");
  append("t1", "perm.rule", rule("network"));
  const never = threadEvents(db, "t1");
  expect(sinceWorkspaceChange(never)).toEqual(never);

  move("t1", "/w1", "/w2");
  const kept = append("t1", "perm.rule", rule("git status"));
  move("t1", "/w2", "/w1");
  expect(sinceWorkspaceChange(threadEvents(db, "t1"))).toEqual([]);
  const later = append("t1", "perm.rule", rule("ls"));
  expect(sinceWorkspaceChange(threadEvents(db, "t1"))).toEqual([later]);
  expect(sinceWorkspaceChange(threadEvents(db, "t1"))).not.toContainEqual(kept);
});

test("a copy that received its events out of order folds them in the thread's order", () => {
  create("t1", "/w1");
  const first = move("t1", "/w1", "/w2");
  const second = move("t1", "/w2", "/w3");
  const [created] = threadEvents(db, "t1");
  expect(currentWorkspace([created!, second, first])).toBe("/w3");
  expect(sinceWorkspaceChange([created!, second, first])).toEqual([]);
});

test("the threads row follows each move, and the list shows it", () => {
  create("t1", "/w1");
  create("old");
  expect(threadWorkspace(db, "t1")).toBe("/w1");
  move("t1", "/w1", "/w2");
  expect(threadWorkspace(db, "t1")).toBe("/w2");
  expect(threadWorkspace(db, "t1")).toBe(currentWorkspace(threadEvents(db, "t1")));
  expect(threadWorkspace(db, "old")).toBeUndefined();
  expect(threadWorkspace(db, "nope")).toBeUndefined();

  const listed = listThreads(db);
  expect(listed.find((thread) => thread.id === "t1")).toMatchObject({ title: "t1", workspace: "/w2" });
  expect("workspace" in listed.find((thread) => thread.id === "old")!).toBe(false);
});

test("a database from before the column is filled in from each thread's first event", () => {
  const older = openDb(":memory:");
  migrate(older, coreMigrations.filter((migration) => migration.id < "core-006"));
  const data = { title: "T", model: "m", effort: "medium", system: "s" };
  const insert = older.query("INSERT INTO threads (id, title, model, updated_at) VALUES (?, 'T', 'm', 'now')");
  const store = older.query("INSERT INTO events (id, origin, origin_seq, thread, type, raw) VALUES (?, 'n', ?, ?, 'thread.created', ?)");
  store.run("e1", 1, "t1", JSON.stringify({ data: { ...data, workspace: "/w1" } }));
  store.run("e2", 2, "old", JSON.stringify({ data }));
  insert.run("t1");
  insert.run("old");

  expect(migrate(older, coreMigrations)).toContain("core-006-thread-workspace");
  expect(threadWorkspace(older, "t1")).toBe("/w1");
  expect(threadWorkspace(older, "old")).toBeUndefined();
});
