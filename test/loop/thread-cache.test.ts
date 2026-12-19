import { beforeEach, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createBus, type Bus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { CACHED_THREADS, createThreadCache } from "../../src/loop/thread-cache.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { AppendInput, Llm, ToolDef } from "../../src/types.ts";

const allowAll = () => [{ tool: "*", effect: "allow" as const }];
const THREAD_READ = "SELECT cursor, raw FROM events WHERE thread = ? ORDER BY cursor";
const clock = createClock();
let db: Database;
let bus: Bus;
let reads: () => number;
let onProbe: () => void;

const probe: ToolDef = { name: "probe", description: "probe", inputSchema: { type: "object" }, parse: (input) => input, kind: "read", parallel: true, title: () => "probe",
  run: async () => (onProbe(), { output: "ran" }),
};

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  bus = createBus();
  onProbe = () => {};
  const spy = spyOn(db, "query");
  reads = () => spy.mock.calls.filter(([sql]) => sql === THREAD_READ).length;
  const data = { title: "T", model: "m", effort: "medium", system: "s", tools: toApiTools([probe]) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
});

// As the HTTP routes and the reply loop write: commit, then publish.
function write(input: AppendInput) {
  const event = appendEvent(db, "node-a", clock, input);
  bus.publish({ type: "event", event });
  return event;
}

const say = (text: string, delivery?: "queue") => write({ thread: "t1", type: "msg.user", data: delivery ? { text, clientId: text, delivery } : { text, clientId: text } });

test("a thread is read once, then kept current by what is published", () => {
  const cache = createThreadCache(db, bus);
  cache.eventsOf("t1");
  say("one");
  say("two");
  expect(cache.eventsOf("t1")).toEqual(threadEvents(db, "t1"));
  expect(reads()).toBe(2);
});

test("a write nobody published is read from the log, in a gap or at the end", () => {
  const cache = createThreadCache(db, bus);
  cache.eventsOf("t1");
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "unpublished", clientId: "u" } });
  say("published");
  expect(cache.eventsOf("t1")).toEqual(threadEvents(db, "t1"));
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "last", clientId: "l" } });
  expect(cache.eventsOf("t1")).toEqual(threadEvents(db, "t1"));
});

test("a redaction drops the thread, so the next read has the rewritten event", () => {
  const cache = createThreadCache(db, bus);
  const secret = write({ thread: "t1", type: "msg.user", data: { text: "my key is hunter2", clientId: "k" } });
  cache.eventsOf("t1");
  bus.publish({ type: "event", event: redact(db, "node-a", clock, secret, "a key")[0]! });
  expect(JSON.stringify(cache.eventsOf("t1"))).not.toContain("hunter2");
  expect(cache.eventsOf("t1")).toEqual(threadEvents(db, "t1"));
});

test("nothing read inside a transaction that rolls back is kept", () => {
  const cache = createThreadCache(db, bus);
  const rolledBack = db.transaction(() => {
    appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "rolled back", clientId: "r" } });
    cache.eventsOf("t1");
    throw new Error("roll back");
  });
  expect(() => rolledBack()).toThrow("roll back");
  say("kept"); // takes the rolled-back write's cursor
  expect(cache.eventsOf("t1")).toEqual(threadEvents(db, "t1"));
});

test("only the threads read most recently are kept", () => {
  const cache = createThreadCache(db, bus);
  for (let i = 0; i <= CACHED_THREADS; i++) cache.eventsOf(`t${i}`);
  const before = reads();
  cache.eventsOf(`t${CACHED_THREADS}`);
  expect(reads()).toBe(before);
  cache.eventsOf("t0");
  expect(reads()).toBe(before + 1);
});

// Every request is checked against one built from a fresh read of the log.
function checkedLlm(turns: FakeTurn[]) {
  const fake = createFakeLlm(turns);
  const seen = { requests: 0, mismatches: 0 };
  const llm: Llm = {
    listModels: fake.listModels,
    stream(req, onEvent, signal) {
      const fresh = buildRequest(threadEvents(db, "t1"), { maxTokens: 1000 });
      seen.requests++;
      if (JSON.stringify(req) !== JSON.stringify(fresh)) seen.mismatches++;
      return fake.stream(req, onEvent, signal);
    },
  };
  return { llm, seen };
}

function deepFreeze(value: unknown) {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const inner of Object.values(value)) deepFreeze(inner);
}

async function run(replies: ReturnType<typeof createReplies>) {
  replies.start("t1");
  while (replies.isRunning("t1")) await Bun.sleep(1);
}

test("a reply's steps read the thread from the log at most once", async () => {
  const call = { text: "", toolCalls: [{ name: "probe", input: {} }] };
  const llm = createFakeLlm([call, call, { text: "done" }]);
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus, maxTokens: 1000, tools: [probe], ownerRules: allowAll });
  say("go");
  await run(replies);
  expect(reads()).toBe(1);
  expect(threadEvents(db, "t1").filter((event) => event.type === "tool.ended")).toHaveLength(2);
});

test("through a steer, a queued message, a redaction and a rewind, each request matches a fresh read", async () => {
  bus.subscribe((frame) => frame.type === "event" && deepFreeze(frame.event));
  const { llm, seen } = checkedLlm([{ text: "", toolCalls: [{ name: "probe", input: {} }] }, { text: "a1" }, { text: "a2" }, { text: "a3" }]);
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus, maxTokens: 1000, tools: [probe], ownerRules: allowAll });
  onProbe = () => (say("steer"), say("queued", "queue"));
  const first = say("u1");
  await run(replies);
  bus.publish({ type: "event", event: redact(db, "node-a", clock, first, "secret")[0]! });
  write({ thread: "t1", type: "checkpoint.restored", data: { checkpointEventId: first.id, files: ["a.txt"], commitBefore: "c1" } });
  write({ thread: "t1", type: "msg.system", data: { text: "The owner rewound workspace files." } });
  say("u2");
  await run(replies);
  expect(seen).toEqual({ requests: 4, mismatches: 0 });
});
