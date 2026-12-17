// A reply starts after whoever asked for it has answered: POST /messages never
// waits on building a request, which grows with the thread.
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { Llm } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";

const THREAD_READ = "SELECT cursor, raw FROM events WHERE thread = ? ORDER BY cursor";
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-start-home-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let desk: ReturnType<typeof startDesk>;
afterEach(() => desk.stop());

// A desk with the real reply loop, counting model calls and those in flight.
async function deskWith(turns: FakeTurn[]) {
  const fake = createFakeLlm(turns);
  const seen = { requests: 0, inFlight: 0, maxInFlight: 0 };
  const llm: Llm = {
    listModels: fake.listModels,
    async stream(req, onEvent, signal) {
      seen.requests++;
      seen.maxInFlight = Math.max(seen.maxInFlight, ++seen.inFlight);
      return fake.stream(req, onEvent, signal).finally(() => seen.inFlight--);
    },
  };
  let replies!: ReturnType<typeof createReplies>;
  desk = startDesk({
    replies: ({ db, bus, clock }) => (replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-test", clock, llm, bus, maxTokens: 1000 })),
  });
  const { id } = await (await desk.api("/api/threads", {})).json();
  const post = (text: string) => desk.api(`/api/threads/${id}/messages`, { text, clientId: text });
  const idle = async () => {
    while (replies.isRunning(id)) await Bun.sleep(1);
  };
  return { id, seen, post, idle, replies: () => replies };
}

test("POST /messages answers before the model is asked or the thread is read", async () => {
  const { id, seen, post, idle } = await deskWith([{ text: "one" }, { text: "two" }]);
  await post("first");
  await idle();
  const spy = spyOn(desk.db, "query");
  const during = { requests: -1, reads: -1 };
  desk.bus.subscribe((frame) => {
    if (frame.type !== "event" || frame.event.type !== "msg.user") return;
    // Runs once the handler that published the message has returned.
    queueMicrotask(() => {
      during.requests = seen.requests - 1;
      during.reads = spy.mock.calls.filter(([sql]) => sql === THREAD_READ).length;
    });
  });
  expect((await post("second")).status).toBe(200);
  await idle();
  expect(during).toEqual({ requests: 0, reads: 0 });
  expect(seen.requests).toBe(2);
  expect(threadEvents(desk.db, id).at(-2)?.type).toBe("msg.assistant");
});

test("the first POST after a restart doesn't read the thread either", async () => {
  const { id, seen, post, idle } = await deskWith([{ text: "one" }]);
  // History a previous desk wrote, never published to this one's cache.
  for (let i = 0; i < 50; i++) appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type: "msg.system", data: { text: `note ${i}` } });
  const spy = spyOn(desk.db, "query");
  const during = { reads: -1 };
  desk.bus.subscribe((frame) => {
    if (frame.type !== "event" || frame.event.type !== "msg.user") return;
    queueMicrotask(() => (during.reads = spy.mock.calls.filter(([sql]) => sql === THREAD_READ).length));
  });
  expect((await post("first")).status).toBe(200);
  await idle();
  expect(during.reads).toBe(0);
  expect(seen.requests).toBe(1);
});

test("a reply with nothing to answer ends without asking the model", async () => {
  const { id, seen, idle } = await deskWith([{ text: "never" }]);
  // An execution a drain left open: the queued message waits for its end.
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type: "execution.started", data: { executionId: "left-open" } });
  const res = await desk.api(`/api/threads/${id}/messages`, { text: "later", clientId: "q", delivery: "queue" });
  expect(res.status).toBe(200);
  await idle();
  expect(seen.requests).toBe(0);
  const ended = threadEvents(desk.db, id).filter((e) => e.type === "execution.ended");
  expect(ended.map((e) => e.data)).toEqual([{ executionId: expect.any(String), outcome: "done" }]);
});

test("two POSTs in a burst never run two replies at once, and both are answered", async () => {
  const { id, seen, post, idle } = await deskWith([{ text: "one", delayMs: 5 }, { text: "two", delayMs: 5 }]);
  await Promise.all([post("a"), post("b")]);
  await idle();
  expect(seen.maxInFlight).toBe(1);
  const types = threadEvents(desk.db, id).map((event) => event.type);
  expect(types.at(-1)).toBe("execution.ended");
  expect(types.filter((type) => type === "execution.started")).toHaveLength(seen.requests);
});

test("a message stored in the next turn, before the model is asked, joins the first request", async () => {
  const { id, seen, post, idle } = await deskWith([{ text: "both" }]);
  desk.bus.subscribe((frame) => {
    const isFirstStart = frame.type === "event" && frame.event.type === "execution.started" && seen.requests === 0;
    if (!isFirstStart) return;
    setTimeout(() => {
      const event = appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type: "msg.user", data: { text: "b", clientId: "b" } });
      desk.bus.publish({ type: "event", event });
    }, 0);
  });
  await post("a");
  await idle();
  expect(seen.requests).toBe(1);
  expect(threadEvents(desk.db, id).filter((e) => e.type === "execution.started")).toHaveLength(1);
});

test("Stop before the model is asked ends the reply stopped without asking", async () => {
  const { id, seen, post, idle, replies } = await deskWith([{ text: "never" }]);
  const posted = post("go");
  let stopped: Promise<boolean> | undefined;
  desk.bus.subscribe((frame) => {
    const isStart = frame.type === "event" && frame.event.type === "execution.started";
    if (isStart) stopped = replies().stop(id);
  });
  await posted;
  expect(await stopped).toBe(true);
  await idle();
  expect(seen.requests).toBe(0);
  const ended = threadEvents(desk.db, id).find((e) => e.type === "execution.ended");
  expect(ended?.data).toMatchObject({ outcome: "stopped" });
});
