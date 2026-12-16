import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendEvent, listThreads, threadEvents } from "../../src/store/events.ts";
import { rewritesFor } from "../../src/store/redact.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;

beforeEach(() => {
  desk = startDesk();
});

afterEach(() => {
  desk.stop();
});

async function newThread(body: unknown = {}): Promise<string> {
  const res = await desk.api("/api/threads", body);
  return ((await res.json()) as { id: string }).id;
}

async function send(thread: string, text: string, clientId: string): Promise<string> {
  const res = await desk.api(`/api/threads/${thread}/messages`, { text, clientId });
  return ((await res.json()) as { eventId: string }).eventId;
}

function titleOf(thread: string): string | undefined {
  return listThreads(desk.db).find((t) => t.id === thread)?.title;
}

function renames(thread: string) {
  return threadEvents(desk.db, thread).filter((e) => e.type === "thread.renamed").map((e) => e.data);
}

test("the owner's first message titles the thread once, just before the message", async () => {
  const id = await newThread();
  const published: string[] = [];
  desk.bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.type));
  const eventId = await send(id, "\n  Fix the build  \nIt fails on main.", "c1");
  await send(id, "And the docs", "c2");

  expect(renames(id)).toEqual([{ title: "Fix the build", auto: true }]);
  expect(titleOf(id)).toBe("Fix the build");
  expect(published).toEqual(["thread.renamed", "msg.user", "msg.user"]);
  expect(threadEvents(desk.db, id).at(1)!.type).toBe("thread.renamed");
  expect(threadEvents(desk.db, id).at(2)!.id).toBe(eventId);
});

test("a long first line is cut to 80 characters", async () => {
  const id = await newThread();
  await send(id, "x".repeat(100), "c1");
  expect(titleOf(id)).toBe("x".repeat(80));
});

test("a peer's message sets no title, and the owner's first one after it does", async () => {
  const id = await newThread();
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type: "msg.user", data: { text: "From afar", clientId: "p1", from: { peer: "m1" } } });
  expect(titleOf(id)).toBe("New thread");
  await send(id, "Mine", "c1");
  expect(titleOf(id)).toBe("Mine");
});

test("a named or renamed thread keeps its title", async () => {
  const named = await newThread({ title: "Plans" });
  await send(named, "Hello", "c1");
  expect(titleOf(named)).toBe("Plans");

  const renamed = await newThread();
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: renamed, type: "thread.renamed", data: { title: "Mine" } });
  await send(renamed, "Hello", "c1");
  expect(renames(renamed)).toEqual([{ title: "Mine" }]);
});

test("a thread the owner already wrote in isn't titled by a later message", async () => {
  const id = await newThread();
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type: "msg.user", data: { text: "Old", clientId: "c0" } });
  await send(id, "Newer", "c1");
  expect(renames(id)).toEqual([]);
  expect(titleOf(id)).toBe("New thread");
});

function redact(thread: string, eventId: string) {
  return desk.api(`/api/threads/${thread}/redact`, { eventId, reason: "secret" });
}

test("redacting the first message blanks its title, in the log, the list and the browser's rewrite", async () => {
  const id = await newThread();
  const first = await send(id, "my key is sk-123", "c1");
  const second = await send(id, "another", "c2");
  const before = threadEvents(desk.db, id);
  const target = before.find((e) => e.id === first)!;
  expect([...rewritesFor(target, before).values()]).toContainEqual({ title: "[redacted]", auto: true });

  expect((await redact(id, second)).status).toBe(200);
  expect(titleOf(id)).toBe("my key is sk-123");
  expect((await redact(id, first)).status).toBe(200);
  expect(renames(id)).toEqual([{ title: "[redacted]", auto: true }]);
  expect(titleOf(id)).toBe("[redacted]");
});

test("redacting the first message keeps a later manual title in the list", async () => {
  const id = await newThread();
  const first = await send(id, "my key is sk-123", "c1");
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type: "thread.renamed", data: { title: "Keys" } });
  await redact(id, first);
  expect(renames(id)).toEqual([{ title: "[redacted]", auto: true }, { title: "Keys" }]);
  expect(titleOf(id)).toBe("Keys");
});
