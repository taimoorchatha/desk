// The threads table knows each thread's chat and where a branch forked, from
// thread.created alone, and the list reports it only for branches.
import { expect, test } from "bun:test";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, listThreads } from "../../src/store/events.ts";
import type { BranchPoint } from "../../src/types.ts";

const created = { title: "T", model: "m", effort: "medium", system: "s", workspace: "/w" };

test("a root, a branch, a branch of a branch and a btw each get their columns", () => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const create = (thread: string, branch?: Omit<BranchPoint, "chat" | "through">, kind?: "btw") => {
    const data = branch ? { ...created, kind, branch: { chat: "root", through: "e9", ...branch } } : created;
    appendEvent(db, "n", clock, { thread, type: "thread.created", data });
  };
  create("root");
  create("b1", { from: "root", after: "e1", how: "after" });
  create("b2", { from: "b1", after: null, how: "edit" });
  create("side", { from: "b2", after: "e2", how: "btw" }, "btw");

  const rows = db.query("SELECT id, chat, branch_from AS branchFrom, branch_after AS branchAfter, kind FROM threads ORDER BY id").all();
  expect(rows).toEqual([
    { id: "b1", chat: "root", branchFrom: "root", branchAfter: "e1", kind: null },
    { id: "b2", chat: "root", branchFrom: "b1", branchAfter: null, kind: null },
    { id: "root", chat: "root", branchFrom: null, branchAfter: null, kind: null },
    { id: "side", chat: "root", branchFrom: "b2", branchAfter: "e2", kind: "btw" },
  ]);

  const listed = new Map(listThreads(db).map((summary) => [summary.id, summary]));
  expect(Object.keys(listed.get("root")!).sort()).toEqual(["id", "model", "title", "updatedAt", "workspace"]);
  expect(listed.get("b1")).toMatchObject({ chat: "root", branchFrom: "root", branchAfter: "e1" });
  expect(listed.get("b2")).toMatchObject({ chat: "root", branchFrom: "b1", branchAfter: null });
  expect(listed.get("b2")).not.toHaveProperty("kind");
  expect(listed.get("side")).toMatchObject({ chat: "root", branchFrom: "b2", kind: "btw" });
});

test("each thread from before the columns is its own chat", () => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations.filter((migration) => migration.id < "core-008"));
  db.run("INSERT INTO threads (id, title, model, updated_at) VALUES ('old', 'T', 'm', 'now')");
  migrate(db, coreMigrations);
  expect(db.query("SELECT chat, branch_from AS branchFrom FROM threads").all()).toEqual([{ chat: "old", branchFrom: null }]);
});
