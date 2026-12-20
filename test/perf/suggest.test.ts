// Suggestions are read on every context-meter menu open, every Settings open
// and every pass while the Observations panel is open, all on desk's one
// event loop. A long chat must stay inside isolation.md's 350 ms stall
// budget: the per-view facts are worked out once, not once per pass.
import { expect, test } from "bun:test";
import { threadOrder } from "../../src/loop/order.ts";
import { createClock } from "../../src/node/clock.ts";
import { keepableLines, listSuggestions } from "../../src/observe/suggest.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";

const EXCHANGES = 1000;
const BUDGET_MS = 350;

test("a 1,000-exchange chat lists its suggestions and keepable lines inside the stall budget", () => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const append = (type: string, data: unknown, parent?: string) => appendEvent(db, "node-test", clock, { thread: "t1", type, data, parent });
  const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
  append("thread.created", { title: "Long chat", model: "fake", effort: "medium", system: "Be brief.", workspace: "/nowhere", tools: [] });
  let from: string | null = null;
  for (let i = 0; i < EXCHANGES; i++) {
    const executionId = `e${i}`;
    append("execution.started", { executionId });
    const asked = append("msg.user", { text: `question ${i}`, clientId: `c${i}` });
    const call = { type: "tool_use", id: `call${i}`, name: "run_command", input: { command: "ls" } };
    append("msg.assistant", { executionId, model: "fake", content: [call], stopReason: "tool_use", usage }, asked.id);
    const result = append("tool.ended", { executionId, callId: `call${i}`, status: "completed", output: "a.ts", ms: 1 });
    append("msg.assistant", { executionId, model: "fake", content: [{ type: "text", text: "done", citations: null }], stopReason: "end_turn", usage }, result.id);
    append("execution.ended", { executionId, outcome: "done" });
    if (i % 5 !== 4) continue;
    const text = `Date: 2026-12-19\n- (14:00) [high] Always test before committing, pass ${i}. (lasting, owner)`;
    append("om.observed", { from, through: result.id, model: "fake", content: [{ type: "text", text, citations: null }], usage, tokens: 100 });
    from = result.id;
  }
  const view = threadOrder(threadEvents(db, "t1"));

  const started = performance.now();
  const suggested = listSuggestions(db);
  const keepable = keepableLines(db, view);
  const ms = performance.now() - started;

  expect(suggested).toHaveLength(EXCHANGES / 5);
  expect(keepable).toHaveLength(EXCHANGES / 5);
  expect(ms).toBeLessThan(BUDGET_MS);
});
