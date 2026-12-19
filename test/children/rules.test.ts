// The "Always" rules a chat a model started inherits from the chats above it.
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { branchView } from "../../src/branches/view.ts";
import { inheritedRules } from "../../src/children/rules.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { BranchPoint, ChildOf, PermissionRule } from "../../src/types.ts";

let db: Database;
const clock = createClock(() => Date.now());
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

const viewOf = (thread: string) => branchView((id) => threadEvents(db, id), thread);
const add = (thread: string, type: string, data: object) => appendEvent(db, "node-a", clock, { thread, type, data });
function created(thread: string, workspace: string, extra: { branch?: BranchPoint; parent?: ChildOf } = {}) {
  add(thread, "thread.created", { title: thread, model: "m", effort: "high", system: "", workspace, ...extra });
}
const byModel = (thread: string, depth = 1): ChildOf => ({ thread, by: "model", call: `call-${thread}`, execution: "e", depth, budget: 1000 });
const curl: PermissionRule = { tool: "run_command", match: "network", effect: "allow" };
const always = (thread: string, rule: PermissionRule) => add(thread, "perm.rule", { rule });

test("a chat a model started gets the Always rules of the chats above it in the same folder, nearest first", () => {
  created("a", "/ws");
  created("c", "/ws", { parent: byModel("a") });
  created("g", "/ws", { parent: byModel("c", 2) });
  always("a", curl);
  always("c", { tool: "run_command", match: "make *", effect: "allow" });
  always("g", { tool: "write_file", effect: "allow" });
  expect(inheritedRules(db, viewOf, "g", "/ws")).toEqual([{ tool: "run_command", match: "make *", effect: "allow" }, curl]);
  expect(inheritedRules(db, viewOf, "a", "/ws")).toEqual([]);
});

test("a chat above in another folder passes nothing down, nor do rules given before it moved here", () => {
  created("a", "/ws");
  created("c", "/ws/sub", { parent: byModel("a") });
  always("a", curl);
  expect(inheritedRules(db, viewOf, "c", "/ws/sub")).toEqual([]);
  add("a", "thread.workspace_changed", { workspace: "/ws/sub" });
  expect(inheritedRules(db, viewOf, "c", "/ws/sub")).toEqual([]);
  always("a", { tool: "write_file", effect: "allow" });
  expect(inheritedRules(db, viewOf, "c", "/ws/sub")).toEqual([{ tool: "write_file", effect: "allow" }]);
});

test("a chat the owner started reads only its own, and stops the climb for the chats under it", () => {
  created("a", "/ws");
  created("o", "/ws", { parent: { thread: "a", by: "owner", depth: 1 } });
  created("m", "/ws", { parent: byModel("o", 2) });
  always("a", curl);
  expect(inheritedRules(db, viewOf, "o", "/ws")).toEqual([]);
  expect(inheritedRules(db, viewOf, "m", "/ws")).toEqual([]);
  always("o", { tool: "write_file", effect: "allow" });
  expect(inheritedRules(db, viewOf, "m", "/ws")).toEqual([{ tool: "write_file", effect: "allow" }]);
});

test("a branch of a child inherits as the child does; a child of a branch reads the branch's view", () => {
  created("a", "/ws");
  const rule = always("a", curl);
  // The branch holds a's rule only in its view, inherited when it forked.
  created("ab", "/ws", { branch: { chat: "a", from: "a", after: null, through: rule.id, how: "after" } });
  created("c", "/ws", { parent: byModel("ab") });
  const own = always("c", { tool: "write_file", effect: "allow" });
  created("cb", "/ws", { branch: { chat: "c", from: "c", after: null, through: own.id, how: "after" } });
  expect(inheritedRules(db, viewOf, "c", "/ws")).toEqual([curl]);
  // The branch's own view already holds c's rule; from above it gets a's.
  expect(inheritedRules(db, viewOf, "cb", "/ws")).toEqual([curl]);
});
