import { expect, test } from "bun:test";
import { act, createElement } from "react";
import { createStore, DEFAULT_TITLE, useRunning, useThread, useThreadLabel } from "../../src/web/store.ts";
import type { ServerFrame, StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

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
const synced: ServerFrame = { type: "synced", cursor: 0 };

function recordNotifications(store: ReturnType<typeof createStore>, keys: string[]) {
  const seen: string[] = [];
  for (const key of keys) store.subscribe(key, () => seen.push(key));
  return seen;
}

test("thread.created adds a summary and notifies threads and the thread", () => {
  const store = createStore();
  store.apply(synced);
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

test("thread.archived marks the summary and notifies the list", () => {
  const store = createStore();
  store.apply(created("a"));
  store.apply(synced);
  const seen = recordNotifications(store, ["threads"]);
  store.apply(event("a", "thread.archived", { archived: true }));
  expect(store.get().threads.get("a")?.archived).toBe(true);
  expect(seen).toEqual(["threads"]);
  store.apply(event("a", "thread.archived", { archived: false }));
  expect(store.get().threads.get("a")?.archived).toBe(false);
});

test("thread.pinned sets and clears the pin order without moving the chat in the list", () => {
  const store = createStore();
  store.apply(created("a"));
  store.apply(created("b"));
  store.apply(synced);
  const activity = store.get().threads.get("a")!.updatedAt;
  store.apply(event("a", "thread.pinned", { pinned: true, order: 1 }));
  store.apply(event("b", "thread.pinned", { pinned: true, order: 2 }));
  expect(store.get().threads.get("a")?.pinOrder).toBe(1);
  expect(store.get().threads.get("b")?.pinOrder).toBe(2);
  store.apply(event("b", "thread.pinned", { pinned: true, order: 0.5 }));
  expect(store.get().threads.get("b")?.pinOrder).toBe(0.5);
  store.apply(event("a", "thread.pinned", { pinned: false }));
  expect(store.get().threads.get("a")?.pinOrder).toBeUndefined();
  expect(store.get().threads.get("a")?.updatedAt).toBe(activity);
});

test("msg.assistant clears the live entry", () => {
  const store = createStore();
  store.apply(synced);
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

test("the connection is connecting until the first sync, then live, and each change is told once", () => {
  const store = createStore();
  const seen = recordNotifications(store, ["connection"]);
  expect(store.get().connection).toBe("connecting");
  store.apply(synced);
  expect(store.get().connection).toBe("live");
  store.setConnection("lost");
  store.setConnection("lost");
  expect(store.get().connection).toBe("lost");
  store.setConnection("connecting");
  store.apply(synced);
  expect(store.get().connection).toBe("live");
  expect(seen).toEqual(["connection", "connection", "connection", "connection"]);
});

test("lostAt is the first loss since the connection was live, kept through a reopen", () => {
  const store = createStore();
  store.apply(synced);
  expect(store.get().lostAt).toBeNull();
  store.setConnection("lost");
  const lostAt = store.get().lostAt;
  expect(lostAt).not.toBeNull();
  store.setConnection("connecting");
  store.setConnection("lost");
  expect(store.get().lostAt).toBe(lostAt);
  store.apply(synced);
  expect(store.get().lostAt).toBeNull();
});

test("redacting the message an auto title came from blanks the thread's title", () => {
  const store = createStore();
  store.apply(event("t", "thread.created", { title: "New thread", model: "m", effort: "medium", system: "" }));
  store.apply(event("t", "thread.renamed", { title: "my key is sk-123", auto: true }));
  const message = event("t", "msg.user", { text: "my key is sk-123", clientId: "c" });
  store.apply(message);
  store.apply(synced);
  const seen = recordNotifications(store, ["threads"]);

  const target = (message as Extract<ServerFrame, { type: "event" }>).event.id;
  store.apply(event("t", "event.redacted", { target, reason: "secret" }));

  expect(store.get().threads.get("t")?.title).toBe("[redacted]");
  expect(seen).toEqual(["threads"]);
});

function replay(store: ReturnType<typeof createStore>, frames: ServerFrame[]) {
  for (const frame of frames) store.apply(frame);
}

function oneThreadLog(count: number): ServerFrame[] {
  const frames = [created("long")];
  for (let i = 1; i < count; i++) frames.push(event("long", "msg.user", { text: `turn ${i}`, clientId: `c${i}` }));
  return frames;
}

test("the first replay notifies each listener once, at sync", () => {
  const store = createStore();
  const keys = ["threads", "thread:a", "thread:b", "thread:c", "synced", "restart"];
  const seen = recordNotifications(store, keys);
  const frames = ["a", "b", "c"].map(created);
  for (let i = 0; i < 20_000; i++) frames.push(event("abc"[i % 3]!, "execution.started", { executionId: `x${i}` }));

  replay(store, frames);
  expect(seen).toEqual([]);
  store.apply(synced);

  expect(seen.toSorted()).toEqual(keys.toSorted());
  const held = [...store.get().events.values()].reduce((sum, list) => sum + list.length, 0);
  expect(held).toBe(20_003);
  expect(store.get().threads.get("c")?.running).toBe(true);
});

test("the first replay takes time linear in the log", () => {
  const fastest = (count: number) => {
    const frames = oneThreadLog(count);
    let best = Infinity;
    for (let run = 0; run < 5; run++) {
      const started = performance.now();
      replay(createStore(), frames);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  fastest(1000);
  const small = fastest(5000);
  const large = fastest(20_000);
  expect(large).toBeLessThan(5 * small);
});

test("events after sync notify one by one, and a reconnect's resent events are dropped", () => {
  const store = createStore();
  const first = created("a");
  replay(store, [first, synced]);
  const before = store.get().events.get("a");
  const seen = recordNotifications(store, ["threads", "thread:a"]);

  store.apply(event("a", "execution.started", { executionId: "x" }));
  expect(seen).toEqual(["thread:a", "threads"]);
  expect(store.get().events.get("a")).not.toBe(before);
  expect(before?.length).toBe(1);

  replay(store, [first, synced]);
  store.apply(event("a", "execution.ended", { executionId: "x", outcome: "done" }));
  expect(seen).toEqual(["thread:a", "threads", "thread:a", "threads"]);
  expect(store.get().events.get("a")?.length).toBe(3);
});

async function mount(element: ReturnType<typeof createElement>) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(element));
  return {
    text: () => dom.container.textContent as string,
    async update(change: () => void) {
      await act(async () => change());
    },
    async unmount() {
      await act(async () => root.unmount());
      dom.uninstall();
    },
  };
}

test("a component subscribed before sync shows the replay once it ends", async () => {
  const store = createStore();
  let renders = 0;
  function Count() {
    renders += 1;
    return `${useThread(store, "long").length} events`;
  }
  const page = await mount(createElement(Count));

  await page.update(() => replay(store, oneThreadLog(50)));
  expect(page.text()).toBe("0 events");
  await page.update(() => store.apply(synced));

  expect(page.text()).toBe("50 events");
  expect(renders).toBe(2);
  await page.unmount();
});

test("useRunning re-renders for its own thread only", async () => {
  const store = createStore();
  replay(store, [created("a"), created("b"), synced]);
  let renders = 0;
  function Dot() {
    renders += 1;
    return useRunning(store, "a") ? "running" : "idle";
  }
  const page = await mount(createElement(Dot));

  await page.update(() => replay(store, [event("b", "execution.started", { executionId: "y" }), event("b", "thread.renamed", { title: "B" })]));
  expect(renders).toBe(1);
  await page.update(() => store.apply(event("a", "execution.started", { executionId: "x" })));

  expect(page.text()).toBe("running");
  expect(renders).toBe(2);
  await page.unmount();
});

test("useThreadLabel names an untitled thread by the owner's first message, and hears only its own thread", async () => {
  const store = createStore();
  const untitled = (thread: string) => event(thread, "thread.created", { title: DEFAULT_TITLE, model: "m", effort: "medium", system: "" });
  replay(store, [untitled("a"), untitled("b"), synced]);
  let renders = 0;
  function Label() {
    renders += 1;
    return useThreadLabel(store, "a") ?? "unknown";
  }
  const page = await mount(createElement(Label));
  expect(page.text()).toBe(DEFAULT_TITLE);

  await page.update(() => store.apply(event("a", "msg.user", { text: "from a peer", clientId: "p", from: { peer: "x" } })));
  expect(page.text()).toBe(DEFAULT_TITLE);
  await page.update(() => store.apply(event("a", "msg.user", { text: "Plan my week", clientId: "c1" })));
  expect(page.text()).toBe("Plan my week");
  const before = renders;
  await page.update(() => replay(store, [event("b", "msg.user", { text: "other", clientId: "c2" }), event("b", "thread.renamed", { title: "B" })]));
  expect(renders).toBe(before);
  await page.update(() => store.apply(event("a", "thread.renamed", { title: "Week" })));
  expect(page.text()).toBe("Week");
  await page.unmount();
});

// A fake requestAnimationFrame that runs its callbacks only when told to.
function fakeFrames() {
  const queued: (() => void)[] = [];
  (globalThis as any).requestAnimationFrame = (fn: () => void) => queued.push(fn);
  return {
    queued,
    run() {
      for (const fn of queued.splice(0)) fn();
    },
    uninstall() {
      delete (globalThis as any).requestAnimationFrame;
    },
  };
}

test("after sync, a burst of frames notifies each changed key once, at the next animation frame", () => {
  const store = createStore();
  replay(store, [created("a"), created("b"), synced]);
  const seen = recordNotifications(store, ["threads", "thread:a", "thread:b", "live:a", "live:b"]);
  const frames = fakeFrames();
  try {
    for (let i = 0; i < 99; i++) store.apply({ type: "live.text", thread: "a", executionId: "x", delta: "." });
    store.apply(event("b", "execution.started", { executionId: "y" }));
    expect(seen).toEqual([]);
    expect(frames.queued.length).toBe(1);

    frames.run();
    expect(seen).toEqual(["live:a", "thread:b", "threads"]);
    expect(store.get().live.get("a")?.text).toBe(".".repeat(99));
  } finally {
    frames.uninstall();
  }
});

test("a component shows the state from after the last frame once the animation frame runs", async () => {
  const store = createStore();
  replay(store, [created("a"), synced]);
  let renders = 0;
  function Count() {
    renders += 1;
    return `${useThread(store, "a").length} events`;
  }
  const page = await mount(createElement(Count));
  const frames = fakeFrames();
  try {
    await page.update(() => {
      for (let i = 0; i < 100; i++) store.apply(event("a", "msg.user", { text: `${i}`, clientId: `c${i}` }));
    });
    expect(page.text()).toBe("1 events");
    await page.update(() => frames.run());

    expect(page.text()).toBe("101 events");
    expect(renders).toBe(2);
  } finally {
    frames.uninstall();
    await page.unmount();
  }
});
