// The cache keeps a branch's view as it keeps a thread's events: the part it
// inherits is built once, its own events are added as they are published,
// and a redaction builds it again, even when the parent has left the cache.
import { beforeEach, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { branchView } from "../../src/branches/view.ts";
import { createBus, type Bus } from "../../src/bus.ts";
import { CACHED_THREADS, createThreadCache } from "../../src/loop/thread-cache.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import type { AppendInput, StoredEvent } from "../../src/types.ts";

const THREAD_READ = "SELECT cursor, raw FROM events WHERE thread = ? ORDER BY cursor";
const clock = createClock();
let db: Database;
let bus: Bus;
let reads: () => number;
let secret: StoredEvent;

// As the routes write: commit, then publish.
function write(input: AppendInput) {
  const event = appendEvent(db, "node-a", clock, input);
  bus.publish({ type: "event", event });
  return event;
}
const say = (thread: string, text: string) => write({ thread, type: "msg.user", data: { text, clientId: text } });
const texts = (view: StoredEvent[]) => view.filter((event) => event.type === "msg.user").map((event) => (event.data as { text: string }).text);
const fromLog = (thread: string) => branchView((id) => threadEvents(db, id), thread);

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  bus = createBus();
  const spy = spyOn(db, "query");
  reads = () => spy.mock.calls.filter(([sql]) => sql === THREAD_READ).length;
  const created = { title: "T", model: "m", effort: "medium", system: "s" };
  write({ thread: "t1", type: "thread.created", data: created });
  secret = say("t1", "the key is sk-1");
  const branch = { chat: "t1", from: "t1", after: secret.id, through: secret.id, how: "after" };
  write({ thread: "b1", type: "thread.created", data: { ...created, branch } });
});

test("a branch's view is read once, then follows its own events only", () => {
  const cache = createThreadCache(db, bus);
  expect(cache.viewOf("b1")).toEqual(fromLog("b1"));
  const afterFirst = reads();
  say("b1", "in the branch");
  say("t1", "in the parent, after the fork");
  expect(texts(cache.viewOf("b1"))).toEqual(["the key is sk-1", "in the branch"]);
  expect(cache.viewOf("b1")).toEqual(fromLog("b1"));
  // The two fromLog reads of t1 and b1; the cache read nothing more.
  expect(reads()).toBe(afterFirst + 2);
  expect(cache.viewOf("t1")).toBe(cache.eventsOf("t1"));
});

test("a redaction in the parent builds the view again, also when the parent left the cache", () => {
  const cache = createThreadCache(db, bus);
  expect(texts(cache.viewOf("b1"))).toEqual(["the key is sk-1"]);
  for (let i = 0; i < CACHED_THREADS; i++) cache.eventsOf(`other-${i}`);
  bus.publish({ type: "event", event: redact(db, "node-a", clock, secret, "leak")[0]! });

  const view = cache.viewOf("b1");
  expect(texts(view)).toEqual(["[redacted]"]);
  expect(view.map((event) => event.type)).toContain("event.redacted");
  expect(view).toEqual(fromLog("b1"));
});

test("a view read inside a transaction that rolls back isn't kept", () => {
  const cache = createThreadCache(db, bus);
  const types = () => cache.viewOf("b1").map((event) => event.type);
  const rollsBack = db.transaction(() => {
    appendEvent(db, "node-a", clock, { thread: "t1", type: "event.redacted", data: { target: secret.id, reason: "leak" } });
    expect(types()).toContain("event.redacted");
    throw new Error("roll back");
  });
  expect(() => rollsBack()).toThrow("roll back");
  expect(types()).not.toContain("event.redacted");
  expect(cache.viewOf("b1")).toEqual(fromLog("b1"));
});
