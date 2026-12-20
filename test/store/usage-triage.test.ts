// A triage call is stored on the parent as child.triaged, and its tokens count
// there: in Activity's rows, in a rebuild, and in a budgeted parent's spend.
import { expect, test } from "bun:test";
import { spentBy } from "../../src/children/budget.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, rebuildProjections } from "../../src/store/events.ts";
import { localDay, usageThisMonth } from "../../src/store/usage.ts";

function desk() {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const append = (thread: string, type: string, data: object) => appendEvent(db, "node-a", clock, { thread, type, data });
  append("p", "thread.created", { title: "P", model: "m", effort: "medium", system: "s", workspace: "/w", tools: [] });
  return { db, append };
}

const usage = { input: 300, output: 40, cacheRead: 0, cacheWrite: 0 };
const triaged = { child: "c", task: "t", choice: "note", by: "worker", reason: "routine" };

test("a triage call's usage lands under the parent with its own provider and model, and a rebuild folds it the same", () => {
  const { db, append } = desk();
  append("p", "child.triaged", { ...triaged, provider: "openai", model: "gpt-mini", usage });
  const rows = usageThisMonth(db, localDay(Date.now()));
  expect(rows.map((row) => [row.thread, row.provider, row.model, row.today.input, row.today.output])).toEqual([["p", "openai", "gpt-mini", 300, 40]]);

  const before = db.query("SELECT * FROM usage_daily").all();
  db.run("DELETE FROM usage_daily");
  rebuildProjections(db);
  expect(db.query("SELECT * FROM usage_daily").all()).toEqual(before);
});

test("a triage that made no call, or one whose record lacks a model, counts nothing and never refuses the append", () => {
  const { db, append } = desk();
  append("p", "child.triaged", { ...triaged, by: "setting" });
  append("p", "child.triaged", { ...triaged, usage });
  append("p", "child.triaged", { ...triaged, model: "m", usage: {} });
  const rows = db.query<{ input: number }, []>("SELECT input FROM usage_daily").all();
  expect(rows).toEqual([{ input: 0 }]);
});

test("a budgeted parent spends its triage calls from its budget", () => {
  const { db, append } = desk();
  append("p", "child.triaged", { ...triaged, model: "claude-haiku-4-5", usage });
  expect(spentBy(db, "p")).toBe(340);
});
