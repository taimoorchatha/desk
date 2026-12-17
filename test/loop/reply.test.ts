import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createBus, type Bus } from "../../src/bus.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { Llm, ServerFrame } from "../../src/types.ts";

const clock = createClock();
let db: Database;
let bus: Bus;
let frames: ServerFrame[];

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  bus = createBus();
  frames = [];
  bus.subscribe((frame) => frames.push(frame));
  const data = { title: "T", model: "claude-opus-5-5", effort: "medium", system: "Be brief." };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
});

function setup(llm: Llm) {
  return createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus, maxTokens: 64000 });
}

function say(text: string) {
  return appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text, clientId: text } });
}

// Resolves on the next macrotask, after the reply has released the thread.
function ended(count: number): Promise<void> {
  return new Promise((resolve) => {
    let seen = 0;
    bus.subscribe((frame) => {
      const isEnd = frame.type === "event" && frame.event.type === "execution.ended";
      if (isEnd && ++seen === count) setTimeout(resolve, 0);
    });
  });
}

function stubLlm(stream: Llm["stream"]): Llm {
  return { listModels: async () => [], stream };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

test("a reply appends started, assistant and ended, and publishes them", async () => {
  const replies = setup(createFakeLlm([{ text: "Hello there", chunks: 3 }]));
  const user = say("Hi");

  const done = ended(1);
  replies.start("t1");
  expect(replies.isRunning("t1")).toBe(true);
  await done;

  const events = threadEvents(db, "t1");
  const types = events.map((e) => e.type);
  expect(types).toEqual(["thread.created", "msg.user", "execution.started", "msg.assistant", "execution.ended"]);
  const [, , started, assistant, end] = events;
  expect(assistant!.parent).toBe(user.id);
  expect(assistant!.data).toMatchObject({ content: [{ type: "text", text: "Hello there" }], stopReason: "end_turn" });
  expect(end!.data).toEqual({ executionId: (started!.data as { executionId: string }).executionId, outcome: "done" });

  const published = frames.filter((f) => f.type === "event").map((f) => f.event);
  expect(published).toEqual([started!, assistant!, end!]);
  const deltas = frames.flatMap((f) => (f.type === "live.text" ? [f.delta] : []));
  expect(deltas.join("")).toBe("Hello there");
  expect(replies.isRunning("t1")).toBe(false);
});

test("starts while running coalesce into one more run, never in parallel", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const fake = createFakeLlm([{ text: "One", delayMs: 5 }, { text: "Two", delayMs: 5 }]);
  const replies = setup(
    stubLlm(async (req, onEvent, signal) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const result = await fake.stream(req, onEvent, signal);
      inFlight--;
      return result;
    }),
  );
  say("First");

  const done = ended(2);
  replies.start("t1");
  while (inFlight === 0) await Bun.sleep(1);
  say("Second");
  replies.start("t1");
  replies.start("t1");
  await done;

  expect(maxInFlight).toBe(1);
  const types = threadEvents(db, "t1").map((e) => e.type);
  expect(types.filter((t) => t === "execution.started")).toHaveLength(2);
  expect(replies.isRunning("t1")).toBe(false);
});

test("a failing model ends the execution as failed and frees the thread", async () => {
  const replies = setup(stubLlm(() => Promise.reject(new Error("overloaded"))));
  say("Hi");
  const done = ended(1);
  replies.start("t1");
  await done;

  const last = threadEvents(db, "t1").at(-1)!;
  expect(last.data).toMatchObject({ outcome: "failed", error: "overloaded" });
  expect(replies.isRunning("t1")).toBe(false);
});

test("a refusal still ends as done", async () => {
  const replies = setup(stubLlm(async (req) => ({ model: req.model, content: [], stopReason: "refusal", usage })));
  say("Hi");
  const done = ended(1);
  replies.start("t1");
  await done;

  const [assistant, end] = threadEvents(db, "t1").slice(-2);
  expect(assistant!.data).toMatchObject({ stopReason: "refusal" });
  expect(end!.data).toMatchObject({ outcome: "done" });
});

test("snapshots and status frames cover a running reply", async () => {
  let release = () => {};
  const replies = setup(
    stubLlm(async (req, onEvent) => {
      onEvent({ type: "status", text: "rate limited" });
      onEvent({ type: "text", delta: "Hel" });
      onEvent({ type: "text", delta: "lo" });
      await new Promise<void>((resolve) => (release = resolve));
      return { model: req.model, content: [], stopReason: "end_turn", usage };
    }),
  );
  say("Hi");

  const done = ended(1);
  replies.start("t1");
  // Past the first 16 ms flush of the streamed text.
  await Bun.sleep(30);

  const [snapshot] = replies.snapshots();
  expect(snapshot).toMatchObject({ type: "live.snapshot", thread: "t1", text: "Hello" });
  expect(frames).toContainEqual(expect.objectContaining({ type: "live.status", text: "rate limited" }));
  release();
  await done;
  expect(replies.snapshots()).toEqual([]);
});

test("a failed reply waits for the next message, then answers both", async () => {
  let calls = 0;
  const replies = setup(
    createFakeLlm(() => {
      calls++;
      if (calls === 1) throw new Error("overloaded");
      return { text: "answer" };
    }),
  );
  say("u1");
  let done = ended(1);
  replies.start("t1");
  await done;
  expect(replies.isRunning("t1")).toBe(false);

  say("u2");
  done = ended(1);
  replies.start("t1");
  await done;

  expect(calls).toBe(2);
  expect(buildRequest(threadEvents(db, "t1"), { maxTokens: 1 }).messages).toEqual([
    { role: "user", content: [{ type: "text", text: "u1" }, { type: "text", text: "u2" }] },
    { role: "assistant", content: [{ type: "text", text: "answer", citations: null }] },
  ]);
});

test("start asks the model nothing when the conversation needs no reply", async () => {
  let requests = 0;
  const fake = createFakeLlm([{ text: "only one" }]);
  const replies = setup(
    stubLlm((req, onEvent, signal) => {
      requests++;
      return fake.stream(req, onEvent, signal);
    }),
  );
  say("Hi");
  const first = ended(1);
  replies.start("t1");
  await first;

  const second = ended(1);
  replies.start("t1");
  await second;
  expect(requests).toBe(1);
  expect(replies.isRunning("t1")).toBe(false);
  expect(threadEvents(db, "t1").at(-1)?.data).toEqual({ executionId: expect.any(String), outcome: "done" });
});
