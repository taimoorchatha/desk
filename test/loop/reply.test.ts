import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createBus, type Bus } from "../../src/bus.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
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
  return createReplies({ db, node: "node-a", clock, llm, bus });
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
  await Bun.sleep(0);

  const [snapshot] = replies.snapshots();
  expect(snapshot).toMatchObject({ type: "live.snapshot", thread: "t1", text: "Hello" });
  expect(frames).toContainEqual(expect.objectContaining({ type: "live.status", text: "rate limited" }));
  release();
  await done;
  expect(replies.snapshots()).toEqual([]);
});

test("every assistant turn follows exactly the messages its request had", async () => {
  const requests: string[] = [];
  const replies = setup(
    createFakeLlm((req) => {
      requests.push(JSON.stringify(req.messages));
      if (requests.length === 2) throw new Error("overloaded");
      return { text: `reply ${requests.length}`, delayMs: 5 };
    }),
  );
  say("u1");
  let done = ended(1);
  replies.start("t1");
  say("u2"); // arrives mid-reply
  await done;
  done = ended(2);
  replies.start("t1"); // fails
  say("u3");
  replies.start("t1"); // coalesced
  await done;

  const final = buildRequest(threadEvents(db, "t1"), { maxTokens: 1 }).messages;
  expect(final.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  for (const [index, message] of final.entries()) {
    if (message.role !== "assistant") continue;
    const text = (message.content as { text: string }[])[0]!.text;
    const requestNumber = Number(text.split(" ")[1]);
    expect(JSON.stringify(final.slice(0, index))).toBe(requests[requestNumber - 1]!);
  }
});
