import { expect, test } from "bun:test";
import { createStore } from "../../src/web/store.ts";
import type { ServerFrame, StoredEvent } from "../../src/types.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): ServerFrame {
  cursor += 1;
  const stored: StoredEvent = {
    id: `e${cursor}`,
    origin: "node",
    originSeq: cursor,
    thread,
    type,
    v: 1,
    at: `0000000000000-${String(cursor).padStart(6, "0")}`,
    epoch: 0,
    data,
    cursor,
  };
  return { type: "event", event: stored };
}

const created = (thread: string) => event(thread, "thread.created", { title: "Hi", model: "m", effort: "medium", system: "" });

function recordNotifications(store: ReturnType<typeof createStore>, keys: string[]) {
  const seen: string[] = [];
  for (const key of keys) store.subscribe(key, () => seen.push(key));
  return seen;
}

test("thread.created adds a summary and notifies threads and the thread", () => {
  const store = createStore();
  const seen = recordNotifications(store, ["threads", "thread:a", "thread:b", "live:a"]);
  store.apply(created("a"));
  expect(seen).toEqual(["thread:a", "threads"]);
  expect(store.get().threads.get("a")).toMatchObject({ id: "a", title: "Hi", model: "m", running: false });
  expect(store.get().events.get("a")?.length).toBe(1);
});

test("a streaming delta notifies only that thread's live key", () => {
  const store = createStore();
  store.apply(created("a"));
  const threadsBefore = store.get().threads;
  const eventsBefore = store.get().events;
  const seen = recordNotifications(store, ["threads", "thread:a", "live:a", "live:b"]);

  store.apply({ type: "live.text", thread: "a", executionId: "x", delta: "Hel" });
  store.apply({ type: "live.text", thread: "a", executionId: "x", delta: "lo" });

  expect(seen).toEqual(["live:a", "live:a"]);
  expect(store.get().live.get("a")).toEqual({ executionId: "x", text: "Hello" });
  expect(store.get().threads).toBe(threadsBefore);
  expect(store.get().events).toBe(eventsBefore);
});

test("replaying the same event twice is harmless", () => {
  const store = createStore();
  const frame = created("a");
  store.apply(frame);
  const seen = recordNotifications(store, ["threads", "thread:a"]);
  store.apply(frame);
  expect(seen).toEqual([]);
  expect(store.get().events.get("a")?.length).toBe(1);
});

test("execution events toggle running and rename changes the title", () => {
  const store = createStore();
  store.apply(created("a"));
  store.apply(event("a", "execution.started", { executionId: "x" }));
  expect(store.get().threads.get("a")?.running).toBe(true);
  store.apply(event("a", "execution.ended", { executionId: "x", outcome: "done" }));
  expect(store.get().threads.get("a")?.running).toBe(false);
  store.apply(event("a", "thread.renamed", { title: "New" }));
  expect(store.get().threads.get("a")?.title).toBe("New");
});

test("msg.assistant clears the live entry", () => {
  const store = createStore();
  store.apply(created("a"));
  store.apply({ type: "live.snapshot", thread: "a", executionId: "x", text: "partial" });
  const seen = recordNotifications(store, ["live:a"]);
  store.apply(event("a", "msg.assistant", { executionId: "x", content: [] }));
  expect(seen).toEqual(["live:a"]);
  expect(store.get().live.has("a")).toBe(false);
});

test("a failed execution clears leftover live text", () => {
  const store = createStore();
  store.apply(created("a"));
  store.apply({ type: "live.text", thread: "a", executionId: "x", delta: "half" });
  store.apply(event("a", "execution.ended", { executionId: "x", outcome: "failed", error: "boom" }));
  expect(store.get().live.has("a")).toBe(false);
});

test("status keeps text, and a new execution starts fresh", () => {
  const store = createStore();
  store.apply({ type: "live.text", thread: "a", executionId: "x", delta: "abc" });
  store.apply({ type: "live.status", thread: "a", executionId: "x", text: "retrying" });
  expect(store.get().live.get("a")).toEqual({ executionId: "x", text: "abc", status: "retrying" });
  store.apply({ type: "live.text", thread: "a", executionId: "y", delta: "new" });
  expect(store.get().live.get("a")).toEqual({ executionId: "y", text: "new" });
});

test("synced moves the cursor forward but never back", () => {
  const store = createStore();
  store.apply({ type: "synced", cursor: 40 });
  expect(store.get().cursor).toBe(40);
  store.apply({ type: "synced", cursor: 10 });
  expect(store.get().cursor).toBe(40);
});

test("dev restart frames set the notice until the next connection syncs", () => {
  const store = createStore();
  const seen = recordNotifications(store, ["restart"]);
  store.apply({ type: "dev.restarting" });
  expect(store.get().restart).toBe("restarting");
  store.apply({ type: "dev.failed" });
  expect(store.get().restart).toBe("failed");
  store.apply({ type: "synced", cursor: 0 });
  expect(store.get().restart).toBeNull();
  expect(seen).toEqual(["restart", "restart", "restart"]);
});

test("redacting the message an auto title came from blanks the thread's title", () => {
  const store = createStore();
  store.apply(event("t", "thread.created", { title: "New thread", model: "m", effort: "medium", system: "" }));
  store.apply(event("t", "thread.renamed", { title: "my key is sk-123", auto: true }));
  const message = event("t", "msg.user", { text: "my key is sk-123", clientId: "c" });
  store.apply(message);
  const seen = recordNotifications(store, ["threads"]);

  const target = (message as Extract<ServerFrame, { type: "event" }>).event.id;
  store.apply(event("t", "event.redacted", { target, reason: "secret" }));

  expect(store.get().threads.get("t")?.title).toBe("[redacted]");
  expect(seen).toEqual(["threads"]);
});
