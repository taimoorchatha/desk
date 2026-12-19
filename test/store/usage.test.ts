import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, rebuildProjections } from "../../src/store/events.ts";
import { localDay, usageThisMonth } from "../../src/store/usage.ts";

const DAY_MS = 86_400_000;
// Midday, so a time zone's offset never moves it to another date
const today = new Date(2026, 11, 18, 12).getTime();
let db: Database;
let now = today;
// A fresh clock for each reply: one clock never goes back, and these tests place replies on earlier days
const clockNow = () => createClock(() => now);
beforeEach(() => {
  now = today;
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function reply(thread: string, model: string, input: number, output: number, provider?: string, cacheRead = input * 10) {
  const usage = { input, output, cacheRead, cacheWrite: 1 };
  const data = { executionId: "e", model, content: [], stopReason: "end_turn", usage, ...(provider && { provider }) };
  appendEvent(db, "node-a", clockNow(), { thread, type: "msg.assistant", data });
}

test("each reply adds to its chat's row for the day, provider and model", () => {
  reply("t1", "claude-opus-5-5", 100, 20);
  reply("t1", "claude-opus-5-5", 50, 5);
  reply("t1", "gpt-6.2-sol", 7, 1, "openai");
  reply("t2", "claude-opus-5-5", 1, 1);
  const rows = usageThisMonth(db, localDay(today)).sort((a, b) => a.thread.localeCompare(b.thread) || a.model.localeCompare(b.model));
  expect(rows.map((row) => [row.thread, row.provider, row.model, row.today.input, row.today.output, row.today.cacheRead, row.today.cacheWrite])).toEqual([
    ["t1", "anthropic", "claude-opus-5-5", 150, 25, 1500, 2],
    ["t1", "openai", "gpt-6.2-sol", 7, 1, 70, 1],
    ["t2", "anthropic", "claude-opus-5-5", 1, 1, 10, 1],
  ]);
});

test("today is told apart from the month, and last month is left out", () => {
  now = today - 5 * DAY_MS;
  reply("t1", "claude-opus-5-5", 100, 0);
  now = today - 30 * DAY_MS;
  reply("t1", "claude-opus-5-5", 9000, 0);
  now = today;
  reply("t1", "claude-opus-5-5", 10, 0);
  const [row] = usageThisMonth(db, localDay(today));
  expect([row!.today.input, row!.month.input]).toEqual([10, 110]);
});

test("a rebuild from the log gives the same rows, and a desk from before the table gets its past replies", () => {
  reply("t1", "claude-opus-5-5", 100, 20);
  now = today - 2 * DAY_MS;
  reply("t2", "claude-sonnet-5-5", 4, 4);
  const before = db.query("SELECT * FROM usage_daily ORDER BY thread").all();
  expect(before).toHaveLength(2);

  db.run("DELETE FROM usage_daily");
  rebuildProjections(db);
  expect(db.query("SELECT * FROM usage_daily ORDER BY thread").all()).toEqual(before);

  db.run("DROP TABLE usage_daily");
  db.run("DELETE FROM migrations WHERE id = 'core-009-usage-daily'");
  migrate(db, coreMigrations);
  expect(db.query("SELECT * FROM usage_daily ORDER BY thread").all()).toEqual(before);
});

test("a reply whose usage lacks numbers is still stored, and counts as zero", () => {
  const data = { executionId: "e", model: "claude-opus-5-5", content: [], stopReason: "end_turn", usage: { output: 3 } };
  appendEvent(db, "node-a", clockNow(), { thread: "t1", type: "msg.assistant", data });
  const [row] = usageThisMonth(db, localDay(today));
  expect(row!.month).toEqual({ input: 0, output: 3, cacheRead: 0, cacheWrite: 0 });

  db.run("DROP TABLE usage_daily");
  db.run("DELETE FROM migrations WHERE id = 'core-009-usage-daily'");
  migrate(db, coreMigrations);
  expect(usageThisMonth(db, localDay(today))[0]!.month).toEqual(row!.month);
});

test("this month's rows are found through the day index, not by scanning older months", () => {
  const plan = db.query<{ detail: string }, [string]>("EXPLAIN QUERY PLAN SELECT * FROM usage_daily WHERE day >= ?").all("2026-12-01");
  expect(plan.map((step) => step.detail).join(" ")).not.toContain("SCAN usage_daily");
});

test("a reply over the model's long-context line is kept apart, and a rebuild and the backfill agree", () => {
  reply("t1", "claude-haiku-5-5", 1_000, 1, undefined, 98_999);
  reply("t1", "claude-haiku-5-5", 1_000, 1, undefined, 149_000);
  reply("t1", "claude-haiku-5-5", 1_000, 1, undefined, 149_000);
  reply("t1", "gpt-6.2-sol", 1_000, 1, "openai", 270_999);
  reply("t1", "gpt-6.2-sol", 1_000, 1, "openai", 300_000);
  reply("t1", "claude-opus-5-5", 1_000, 1, undefined, 900_000);
  const read = () => usageThisMonth(db, localDay(today)).map((row) => [row.model, row.isLong, row.month.cacheRead]).sort().join(" ");
  const expected = "claude-haiku-5-5,false,98999 claude-haiku-5-5,true,298000 claude-opus-5-5,false,900000 gpt-6.2-sol,false,270999 gpt-6.2-sol,true,300000";
  expect(read()).toBe(expected);

  db.run("DELETE FROM usage_daily");
  rebuildProjections(db);
  expect(read()).toBe(expected);

  db.run("DROP TABLE usage_daily");
  db.run("DELETE FROM migrations WHERE id = 'core-009-usage-daily'");
  migrate(db, coreMigrations);
  expect(read()).toBe(expected);
});

test("the backfill marks a long prompt only where the live fold does: a priced model, by provider kind and dated name", () => {
  reply("t1", "gpt-4o", 1_000, 1, "openai", 300_000);
  reply("t1", "gpt-6.2-sol", 1_000, 1, "openai-2", 300_000);
  reply("t1", "gpt-6.2-sol", 1_000, 1, "ollama", 300_000);
  reply("t1", "claude-haiku-5-5-20261001", 1_000, 1, undefined, 149_000);
  reply("t1", "claude-haiku-5-5-preview", 1_000, 1, undefined, 149_000);
  const read = () => usageThisMonth(db, localDay(today)).map((row) => [row.provider, row.model, row.isLong]).sort().join(" ");
  const live = read();
  expect(live).toBe("anthropic,claude-haiku-5-5-20261001,true anthropic,claude-haiku-5-5-preview,false ollama,gpt-6.2-sol,false openai,gpt-4o,false openai-2,gpt-6.2-sol,true");

  db.run("DROP TABLE usage_daily");
  db.run("DELETE FROM migrations WHERE id = 'core-009-usage-daily'");
  migrate(db, coreMigrations);
  expect(read()).toBe(live);
});

function summaryCall(type: string, extra: object = {}) {
  const usage = { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 };
  const data = { model: "claude-opus-5-5", usage, ...extra };
  appendEvent(db, "node-a", clockNow(), { thread: "t1", type, data });
}

test("compaction, prepared and summary calls add to the chat's row like replies, and a rebuild agrees", () => {
  reply("t1", "claude-opus-5-5", 100, 20, undefined, 0);
  summaryCall("context.compacted");
  summaryCall("context.prepared");
  summaryCall("context.summarised");
  const read = () => usageThisMonth(db, localDay(today)).map((row) => [row.model, row.month.input, row.month.output]);
  expect(read()).toEqual([["claude-opus-5-5", 3100, 620]]);

  const before = db.query("SELECT * FROM usage_daily").all();
  db.run("DELETE FROM usage_daily");
  rebuildProjections(db);
  expect(db.query("SELECT * FROM usage_daily").all()).toEqual(before);
});

test("a compaction that applied a prepared summary isn't counted again", () => {
  summaryCall("context.prepared");
  summaryCall("context.compacted", { prepared: "the prepared event's id" });
  expect(usageThisMonth(db, localDay(today))[0]!.month.input).toBe(1000);
});

test("a failed compaction counts when it was billed, and not when it wasn't", () => {
  summaryCall("context.compaction_failed", { reason: "the summary was cut off" });
  expect(usageThisMonth(db, localDay(today))[0]!.month.input).toBe(1000);
  summaryCall("context.compaction_failed", { reason: "no connection", usage: undefined });
  expect(usageThisMonth(db, localDay(today))[0]!.month.input).toBe(1000);
});

test("a summary call on another provider is kept under that provider", () => {
  summaryCall("context.compacted", { provider: "openai", model: "gpt-6.2-sol" });
  expect(usageThisMonth(db, localDay(today)).map((row) => [row.provider, row.model])).toEqual([["openai", "gpt-6.2-sol"]]);
});
