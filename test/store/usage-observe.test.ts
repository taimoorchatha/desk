// Observational memory's own calls (docs/spec/observational-memory.md, OMG)
// are stored on the chat as om.* events, and their tokens count there: in
// Activity's rows, in a rebuild, and in a budgeted chat's spend.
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
  const append = (type: string, data: object) => appendEvent(db, "node-a", clock, { thread: "t", type, data });
  append("thread.created", { title: "T", model: "claude-sonnet-5-5", effort: "medium", system: "s", workspace: "/w", tools: [] });
  return { db, append };
}

const usage = { input: 300, output: 40, cacheRead: 0, cacheWrite: 0 };
const notes = [{ type: "text", text: "Date: 2026-12-20\n- (12:00) [medium] Read a file.", citations: null }];

test("a pass, a reflection and a billed failure land under the chat with their own model, and a rebuild folds them the same", () => {
  const { db, append } = desk();
  append("om.observed", { from: null, through: "x", model: "claude-haiku-5-5", content: notes, usage, tokens: 6000 });
  append("om.reflected", { through: "y", model: "claude-haiku-5-5", content: notes, usage });
  append("om.failed", { what: "observe", reason: "the observer wrote no dated line", provider: "openai", model: "gpt-mini", usage });

  const rows = usageThisMonth(db, localDay(Date.now())).map((row) => [row.thread, row.provider, row.model, row.today.input, row.today.output]);
  expect(rows).toEqual([
    ["t", "anthropic", "claude-haiku-5-5", 600, 80],
    ["t", "openai", "gpt-mini", 300, 40],
  ]);

  const before = db.query("SELECT * FROM usage_daily").all();
  db.run("DELETE FROM usage_daily");
  rebuildProjections(db);
  expect(db.query("SELECT * FROM usage_daily").all()).toEqual(before);
});

test("a failure with no call, a dismissal, or a record lacking a model counts nothing and never refuses the append", () => {
  const { db, append } = desk();
  append("om.failed", { what: "observe", reason: "timed out" });
  append("om.suggestion_dismissed", { observed: "x", line: 1 });
  append("om.observed", { from: null, through: "x", content: notes, usage, tokens: 1 });
  append("om.reflected", { through: "y", model: "m", content: notes });
  append("om.observed", { from: null, through: "x", model: "m", content: notes, usage: {}, tokens: 1 });

  expect(db.query("SELECT input, output FROM usage_daily").all()).toEqual([{ input: 0, output: 0 }]);
});

test("a budgeted chat spends its observer's calls from its budget", () => {
  const { db, append } = desk();
  append("om.observed", { from: null, through: "x", model: "claude-haiku-5-5", content: notes, usage, tokens: 6000 });
  append("om.reflected", { through: "y", model: "claude-haiku-5-5", content: notes, usage });
  expect(spentBy(db, "t")).toBe(680);
});
