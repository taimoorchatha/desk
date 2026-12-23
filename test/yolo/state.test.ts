import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, countedTokens, threadEvents, threadMode } from "../../src/store/events.ts";
import type { EventData, Usage } from "../../src/types.ts";
import { yoloState } from "../../src/yolo/state.ts";

const clock = createClock();
let db: Database;

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  append("thread.created", { title: "T", model: "m", effort: "high", system: "s" });
});

function append(type: string, data: unknown) {
  return appendEvent(db, "node-a", clock, { thread: "t1", type, data });
}

function setMode(data: EventData["perm.mode_changed"]) {
  return append("perm.mode_changed", data);
}

function reply(usage: Usage) {
  append("msg.assistant", { executionId: "e", model: "m", content: [], stopReason: "end_turn", usage });
}

// The row and the browser's fold must always agree.
function both() {
  const row = threadMode(db, "t1");
  const { since: _, ...folded } = yoloState(threadEvents(db, "t1"));
  expect(folded).toEqual(row);
  return row;
}

test("a chat with no mode event is in default", () => {
  expect(both()).toEqual({ mode: "default", pinned: false, cap: 0, spent: 0 });
});

test("countedTokens counts cache reads at a tenth, rounded up", () => {
  expect(countedTokens({ input: 100, output: 20, cacheRead: 1000, cacheWrite: 5 })).toBe(225);
  expect(countedTokens({ input: 0, output: 0, cacheRead: 1, cacheWrite: 0 })).toBe(1);
});

test("turning YOLO on sets the cap and counts only while on", () => {
  reply({ input: 500, output: 0, cacheRead: 0, cacheWrite: 0 });
  setMode({ mode: "yolo", by: "owner", capTokens: 1000 });
  expect(both()).toEqual({ mode: "yolo", pinned: false, cap: 1000, spent: 0 });

  reply({ input: 10, output: 20, cacheRead: 300, cacheWrite: 4 });
  expect(both().spent).toBe(64);

  setMode({ mode: "default", by: "cap" });
  reply({ input: 999, output: 0, cacheRead: 0, cacheWrite: 0 });
  expect(both()).toEqual({ mode: "default", pinned: false, cap: 1000, spent: 64 });
});

test("switching YOLO modes or pinning keeps the session", () => {
  const start = setMode({ mode: "yolo", by: "owner", capTokens: 1000 });
  reply({ input: 50, output: 0, cacheRead: 0, cacheWrite: 0 });
  setMode({ mode: "yolo_network", by: "owner", capTokens: 7 });
  setMode({ mode: "yolo_network", by: "owner", pinned: true });
  reply({ input: 25, output: 0, cacheRead: 0, cacheWrite: 0 });

  expect(both()).toEqual({ mode: "yolo_network", pinned: true, cap: 1000, spent: 75 });
  expect(yoloState(threadEvents(db, "t1")).since).toBe(start.id);
});

test("off then on starts a new session with a new cap", () => {
  setMode({ mode: "yolo", by: "owner", capTokens: 1000, pinned: true });
  reply({ input: 50, output: 0, cacheRead: 0, cacheWrite: 0 });
  setMode({ mode: "default", by: "owner" });
  expect(both().pinned).toBe(false);

  const again = setMode({ mode: "yolo", by: "owner", capTokens: 2000 });
  expect(both()).toEqual({ mode: "yolo", pinned: false, cap: 2000, spent: 0 });
  expect(yoloState(threadEvents(db, "t1")).since).toBe(again.id);
});

test("another chat's mode and usage leave this one alone", () => {
  setMode({ mode: "yolo", by: "owner", capTokens: 1000 });
  appendEvent(db, "node-a", clock, { thread: "t2", type: "perm.mode_changed", data: { mode: "yolo", by: "owner", capTokens: 5 } });
  appendEvent(db, "node-a", clock, {
    thread: "t2",
    type: "msg.assistant",
    data: { executionId: "e", model: "m", content: [], stopReason: "end_turn", usage: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 } },
  });
  expect(both().spent).toBe(0);
  expect(threadMode(db, "t2").spent).toBe(3);
});

test("summaries desk writes count toward the cap, once, and only while on", () => {
  const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
  const summary = { model: "m", usage };
  append("context.compacted", { ...summary, how: "desk", by: "owner", through: "x", content: [], stopReason: "end_turn", tokens: { before: 9, after: 3 } });
  setMode({ mode: "yolo", by: "owner", capTokens: 1000 });

  append("context.compacted", { ...summary, how: "desk", by: "auto", through: "x", content: [], stopReason: "end_turn", tokens: { before: 9, after: 3 } });
  expect(both().spent).toBe(110);
  append("context.prepared", { ...summary, through: "x", how: "desk", content: [], stopReason: "end_turn", tokens: { before: 9, after: 3 } });
  expect(both().spent).toBe(220);
  append("context.summarised", { ...summary, through: "x", content: [], stopReason: "end_turn", continuedIn: "t2" });
  expect(both().spent).toBe(330);
  // Applying the prepared summary copies its usage, which was counted when it was written.
  append("context.compacted", { ...summary, how: "desk", by: "auto", through: "x", content: [], stopReason: "end_turn", prepared: "p1", tokens: { before: 9, after: 3 } });
  expect(both().spent).toBe(330);
});

test("a failed compaction counts toward the cap when it was billed", () => {
  setMode({ mode: "yolo", by: "owner", capTokens: 1000 });
  const failed = { by: "auto", executionId: "e", model: "m", reason: "the summary was cut off" };
  append("context.compaction_failed", { ...failed, usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } });
  expect(both().spent).toBe(110);
  append("context.compaction_failed", failed);
  expect(both().spent).toBe(110);
});

// A tightening (docs/spec/observational-memory.md, OMG): the observer and
// reflector run beside the chat, so their tokens spend from its cap too.
test("observer passes, reflections and billed observer failures count toward the cap, only while on", () => {
  const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
  const content = [{ type: "text", text: "- (12:00) [medium] a note", citations: null }];
  append("om.observed", { from: null, through: "x", model: "claude-haiku-5-5", content, usage, tokens: 6000 });
  setMode({ mode: "yolo", by: "owner", capTokens: 1000 });

  append("om.observed", { from: "x", through: "y", model: "claude-haiku-5-5", content, usage, tokens: 6000 });
  expect(both().spent).toBe(110);
  append("om.reflected", { through: "p1", model: "claude-haiku-5-5", content, usage });
  expect(both().spent).toBe(220);
  append("om.failed", { what: "observe", reason: "no dated line", model: "claude-haiku-5-5", usage });
  expect(both().spent).toBe(330);
  append("om.failed", { what: "observe", reason: "timed out" });
  append("om.suggestion_dismissed", { observed: "p1", line: 2 });
  expect(both().spent).toBe(330);
});

test("an agent chat's session counts turns, not tokens, from capTurns", () => {
  setMode({ mode: "yolo_network", by: "owner", capTurns: 2 });
  reply({ input: 500, output: 500, cacheRead: 0, cacheWrite: 0 });
  append("execution.ended", { executionId: "e", status: "completed" });
  expect(both()).toEqual({ mode: "yolo_network", pinned: false, cap: 2, spent: 1, unit: "turns" });
  append("execution.ended", { executionId: "e2", status: "completed" });
  expect(both().spent).toBe(2);
  // A new session in tokens counts tokens again.
  setMode({ mode: "default", by: "owner" });
  setMode({ mode: "yolo", by: "owner", capTokens: 1000 });
  append("execution.ended", { executionId: "e3", status: "completed" });
  expect(both()).toEqual({ mode: "yolo", pinned: false, cap: 1000, spent: 0 });
});
