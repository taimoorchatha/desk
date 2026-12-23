import { beforeEach, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { EventData } from "../../src/event-types.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, COLD_TYPES, coreMigrations, eventsAfter, eventsOfTypes, listThreads, newestAt, newestCursor, threadEvents } from "../../src/store/events.ts";

let db: Database;
const clock = createClock();
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function createThread(thread: string, title: string) {
  const data = { title, model: "claude-opus-5-5", effort: "medium", system: "Be brief." };
  return appendEvent(db, "node-a", clock, { thread, type: "thread.created", data });
}

test("an appended event carries its envelope and reads back the same", () => {
  const created = createThread("t1", "First");
  const user = appendEvent(db, "node-a", clock, {
    thread: "t1",
    type: "msg.user",
    data: { text: "hi", clientId: "c1" },
    parent: created.id,
  });

  expect(user.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  expect(user).toMatchObject({ origin: "node-a", originSeq: 2, v: 1, epoch: 0, parent: created.id });
  expect(user.at > created.at).toBe(true);
  expect(user.cursor).toBe(created.cursor + 1);
  expect(threadEvents(db, "t1")).toEqual([created, user]);
  expect("parent" in created).toBe(false);
});

test("sequences have no gaps over 1,000 appends, per origin", () => {
  for (let i = 0; i < 1000; i++) {
    const node = i % 3 === 0 ? "node-b" : "node-a";
    appendEvent(db, node, clock, { thread: "t1", type: "test.ping", data: { i } });
  }
  const all = eventsAfter(db, 0, 2000);
  expect(all.length).toBe(1000);
  for (const node of ["node-a", "node-b"]) {
    const seqs = all.filter((e) => e.origin === node).map((e) => e.originSeq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  }
});

test("raw round-trips an unknown type with extra fields untouched", () => {
  const data = { nested: { list: [1, "two", null], flag: false }, "odd key": "ü ✓" };
  const event = appendEvent(db, "node-a", clock, { thread: "t9", type: "future.thing", data, v: 3 });

  const row = db.query<{ raw: string }, [string]>("SELECT raw FROM events WHERE id = ?").get(event.id);
  const { cursor, ...envelope } = event;
  expect(JSON.parse(row!.raw)).toEqual(envelope);
  expect(threadEvents(db, "t9")[0]!.data).toEqual(data);
  expect(threadEvents(db, "t9")[0]!.v).toBe(3);
});

test("eventsAfter pages by cursor with a default limit of 500", () => {
  for (let i = 0; i < 510; i++) appendEvent(db, "node-a", clock, { thread: "t1", type: "test.ping", data: i });
  const firstPage = eventsAfter(db, 0);
  expect(firstPage.length).toBe(500);
  const rest = eventsAfter(db, firstPage.at(-1)!.cursor);
  expect(rest.map((e) => e.data)).toEqual([500, 501, 502, 503, 504, 505, 506, 507, 508, 509]);
  expect(eventsAfter(db, 0, 2).map((e) => e.data)).toEqual([0, 1]);
});

test("eventsAfter leaves out the types it is told to skip, and its limit counts only the rest", () => {
  for (let i = 0; i < 6; i++) {
    const type = i % 3 === 0 ? "test.ping" : "import.message";
    appendEvent(db, "node-a", clock, { thread: "t1", type, data: i });
  }
  const kept = eventsAfter(db, 0, 500, ["import.message"]);
  expect(kept.map((e) => e.data)).toEqual([0, 3]);
  expect(eventsAfter(db, 0, 1, ["import.message", "other"]).map((e) => e.data)).toEqual([0]);
  expect(eventsAfter(db, kept.at(-1)!.cursor, 500, ["import.message"])).toEqual([]);
  expect(eventsAfter(db, 0).length).toBe(6);
});

test("a replay that skips the cold types reads the log through events_warm, never past every cold row", () => {
  const query = spyOn(db, "query");
  eventsAfter(db, 0, 500, COLD_TYPES);
  const sql = query.mock.calls.at(-1)![0];
  query.mockRestore();
  const plan = db.query<{ detail: string }, [number, number]>(`EXPLAIN QUERY PLAN ${sql}`).all(0, 500);
  expect(plan.map((row) => row.detail)).toEqual(["SEARCH events USING INDEX events_warm (cursor>?)"]);
});

test("a skipped type with a quote in it is matched as text", () => {
  appendEvent(db, "node-a", clock, { thread: "t1", type: "it's", data: 0 });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "test.ping", data: 1 });
  expect(eventsAfter(db, 0, 500, ["it's"]).map((e) => e.data)).toEqual([1]);
});

test("newestCursor is the last event's cursor, or 0 in an empty log", () => {
  expect(newestCursor(db)).toBe(0);
  appendEvent(db, "node-a", clock, { thread: "t1", type: "test.ping", data: 0 });
  const last = appendEvent(db, "node-a", clock, { thread: "t1", type: "import.message", data: 1 });
  expect(newestCursor(db)).toBe(last.cursor);
});

test("threadEvents returns only that thread, in cursor order", () => {
  createThread("t1", "One");
  createThread("t2", "Two");
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "a", clientId: "1" } });
  expect(threadEvents(db, "t1").map((e) => e.type)).toEqual(["thread.created", "msg.user"]);
  expect(threadEvents(db, "t2").length).toBe(1);
  expect(threadEvents(db, "nope")).toEqual([]);
});

test("eventsOfTypes finds events by type, in one thread or in all, in log order", () => {
  appendEvent(db, "node-a", clock, { thread: "t1", type: "a", data: 1 });
  appendEvent(db, "node-a", clock, { thread: "t2", type: "b", data: 2 });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "c", data: 3 });
  appendEvent(db, "node-a", clock, { thread: "t2", type: "a", data: 4 });
  expect(eventsOfTypes(db, ["a", "c"]).map((e) => e.data)).toEqual([1, 3, 4]);
  expect(eventsOfTypes(db, ["a", "b"], "t2").map((e) => e.data)).toEqual([2, 4]);
  expect(eventsOfTypes(db, ["x"])).toEqual([]);
  const plan = db.query("EXPLAIN QUERY PLAN SELECT raw FROM events WHERE type IN ('a') AND thread = 't1'").all();
  expect(JSON.stringify(plan)).toContain("events_type");
});

test("the threads projection matches the log", () => {
  createThread("t1", "One");
  createThread("t2", "Two");
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.renamed", data: { title: "Renamed" } });
  appendEvent(db, "node-a", clock, { thread: "t2", type: "msg.user", data: { text: "x", clientId: "2" } });

  const fromLog = ["t2", "t1"].map((thread) => {
    const events = threadEvents(db, thread);
    const created = events[0]!.data as { title: string; model: string };
    const renames = events.filter((e) => e.type === "thread.renamed");
    const title = renames.length ? (renames.at(-1)!.data as { title: string }).title : created.title;
    return { id: thread, title, model: created.model, updatedAt: events.at(-1)!.at };
  });
  expect(listThreads(db)).toEqual(fromLog);
  expect(listThreads(db)[1]!.title).toBe("Renamed");
});

test("thread.archived sets and clears the summary's archived flag", () => {
  createThread("t1", "One");
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.archived", data: { archived: true } });
  expect(listThreads(db)[0]!.archived).toBe(true);
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.archived", data: { archived: false } });
  expect(listThreads(db)[0]).not.toHaveProperty("archived");
});

const pin = (thread: string, data: EventData["thread.pinned"]) => appendEvent(db, "node-a", clock, { thread, type: "thread.pinned", data });
const pinOrders = () => Object.fromEntries(listThreads(db).map((thread) => [thread.id, thread.pinOrder]));

test("thread.pinned sets, moves and clears the pin order, whatever its sign", () => {
  for (const id of ["t1", "t2", "t3"]) createThread(id, id);
  pin("t1", { pinned: true, order: 1 });
  pin("t2", { pinned: true, order: 2 });
  expect(pinOrders()).toEqual({ t1: 1, t2: 2, t3: undefined });
  pin("t3", { pinned: true, order: 1.5 });
  expect(pinOrders()).toEqual({ t1: 1, t2: 2, t3: 1.5 });
  pin("t1", { pinned: false });
  expect(pinOrders()).toEqual({ t1: undefined, t2: 2, t3: 1.5 });
  expect(listThreads(db).find((thread) => thread.id === "t1")).not.toHaveProperty("pinOrder");
});

// The server and the browser read the order off the event, so they cannot
// disagree about a pin that carries none: there is no such pin.
test("a pin carries its order", () => {
  createThread("t1", "One");
  // @ts-expect-error a pin without an order does not type-check
  void (() => pin("t1", { pinned: true }));
  pin("t1", { pinned: true, order: -5 });
  expect(pinOrders()).toEqual({ t1: -5 });
});

test("pinning is not activity: the chat keeps its place among the rest", () => {
  createThread("t1", "One");
  const before = listThreads(db)[0]!.updatedAt;
  pin("t1", { pinned: true, order: 1 });
  pin("t1", { pinned: false });
  expect(listThreads(db)[0]!.updatedAt).toBe(before);
});

test("a failed append leaves no event and no projection change", () => {
  createThread("t1", "One");
  expect(() => createThread("t1", "Duplicate")).toThrow();
  expect(threadEvents(db, "t1").length).toBe(1);
  expect(listThreads(db).map((t) => t.title)).toEqual(["One"]);
});

test("newestAt gives the last appended event's stamp, or null for an empty log", () => {
  expect(newestAt(db)).toBeNull();
  createThread("t1", "One");
  const last = appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "a", clientId: "1" } });
  expect(newestAt(db)).toBe(last.at);
});

test("the client_ids migration fills in existing messages, keeping the first of each clientId", () => {
  const old = openDb(":memory:");
  migrate(old, coreMigrations.slice(0, 2));
  const say = (thread: string, clientId: string) =>
    appendEvent(old, "node-a", clock, { thread, type: "msg.user", data: { text: "hi", clientId } }).id;
  const first = say("t1", "c1");
  say("t1", "c1");
  const other = say("t2", "c1");
  migrate(old, coreMigrations);
  const rows = old.query("SELECT thread, client_id AS clientId, event_id AS eventId FROM client_ids ORDER BY thread").all();
  expect(rows).toEqual([
    { thread: "t1", clientId: "c1", eventId: first },
    { thread: "t2", clientId: "c1", eventId: other },
  ]);
});
