import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { createBus } from "../../src/bus.ts";
import { createGuard, guardMigrations, type Guard } from "../../src/http/guard.ts";
import { createLive, type LiveSocket } from "../../src/http/live.ts";
import type { Replies } from "../../src/http/routes.ts";
import { createClock } from "../../src/node/clock.ts";
import { createTyping, type Typing } from "../../src/peers/typing.ts";
import { migrate } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadMode } from "../../src/store/events.ts";
import type { ServerFrame } from "../../src/types.ts";
import { signedInHeaders, startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;

beforeEach(() => {
  desk = startDesk();
});

afterEach(() => {
  desk.stop();
});

// Opens /api/live and collects every frame the server sends.
async function connect(): Promise<{ ws: WebSocket; frames: ServerFrame[] }> {
  // Bun's WebSocket accepts headers; its types only describe the browser constructor.
  const options = { headers: desk.headers } as unknown as string[];
  const ws = new WebSocket(`ws://${desk.host}/api/live`, options);
  const frames: ServerFrame[] = [];
  ws.onmessage = (e) => frames.push(JSON.parse(e.data as string));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  return { ws, frames };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

function append(thread: string, n: number): void {
  for (let i = 0; i < n; i++) appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type: "note", data: i });
}

const shapes = (frames: ServerFrame[]) => frames.map((f) => (f.type === "event" ? `event ${f.event.cursor}` : f.type));

test("a cross-origin upgrade is refused before the socket opens", async () => {
  const res = await fetch(`http://${desk.host}/api/live`, {
    headers: {
      ...desk.headers,
      origin: "http://evil.example",
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    },
  });
  expect(res.status).toBe(403);
});

test("hello replays the log, says synced, sends snapshots, then goes live", async () => {
  append("t1", 2);
  desk.snapshots.push({ type: "live.snapshot", thread: "t1", executionId: "x1", text: "Hel" });
  const { ws, frames } = await connect();
  ws.send(JSON.stringify({ type: "hello", after: 0 }));
  await until(() => frames.length === 4);
  expect(shapes(frames)).toEqual(["event 1", "event 2", "synced", "live.snapshot"]);
  expect(frames[2]).toEqual({ type: "synced", cursor: 2 });

  desk.bus.publish({ type: "live.text", thread: "t1", executionId: "x1", delta: "lo" });
  await desk.api(`/api/threads`, {});
  await until(() => frames.length === 6);
  expect(shapes(frames).slice(4)).toEqual(["live.text", "event 3"]);
  ws.close();
});

test("reconnecting from a cursor receives only newer events", async () => {
  append("t1", 3);
  const { ws, frames } = await connect();
  ws.send(JSON.stringify({ type: "hello", after: 2 }));
  await until(() => frames.some((f) => f.type === "synced"));
  expect(shapes(frames)).toEqual(["event 3", "synced"]);
  expect(frames[1]).toEqual({ type: "synced", cursor: 3 });
  ws.close();
});

test("replay pages through more than one batch", async () => {
  append("t1", 1201);
  const { ws, frames } = await connect();
  ws.send(JSON.stringify({ type: "hello", after: 0 }));
  await until(() => frames.some((f) => f.type === "synced"));
  expect(frames).toHaveLength(1202);
  expect(frames.at(-1)).toEqual({ type: "synced", cursor: 1201 });
  ws.close();
});

test("malformed frames are ignored and a later hello still works", async () => {
  append("t1", 1);
  const { ws, frames } = await connect();
  ws.send("not json");
  ws.send(JSON.stringify({ type: "hello", after: "zero" }));
  ws.send(JSON.stringify({ type: "bye" }));
  ws.send(JSON.stringify({ type: "hello", after: 0 }));
  await until(() => frames.some((f) => f.type === "synced"));
  expect(shapes(frames)).toEqual(["event 1", "synced"]);
  ws.close();
});

test("closing the socket unsubscribes it from the bus", async () => {
  const subscribe = desk.bus.subscribe;
  let active = 0;
  desk.bus.subscribe = (fn) => {
    active++;
    const off = subscribe(fn);
    return () => {
      active--;
      off();
    };
  };
  const { ws, frames } = await connect();
  ws.send(JSON.stringify({ type: "hello", after: 0 }));
  await until(() => frames.length === 1);
  expect(active).toBe(1);
  ws.close();
  await until(() => active === 0);
});

// The live handler on its own, with sockets whose queue empties only when the
// test calls drain, as a slow reader's would.
function bareLive(highWaterMark = 64 * 1024, typing?: Typing, after?: (ms: number, run: () => void) => () => void) {
  const db = new Database(":memory:", { strict: true });
  migrate(db, coreMigrations);
  const bus = createBus();
  const clock = createClock();
  const snapshots: ServerFrame[] = [];
  const replies = { snapshots: () => snapshots } as unknown as Replies;
  const session = { hash: "h", expiresAt: Infinity };
  const guard = { check: () => null, sessionOf: () => session, hasSession: () => true, onSessionsEnded: () => {} } as unknown as Guard;
  const live = createLive({ db, node: "node-test", clock, bus, replies, guard, highWaterMark, typing, after });
  // Counted from here, so only the sockets' subscriptions count, not the
  // open-chats tracker's, which lasts as long as desk.
  let subscribers = 0;
  const subscribe = bus.subscribe;
  bus.subscribe = (fn) => {
    subscribers++;
    const off = subscribe(fn);
    return () => {
      subscribers--;
      off();
    };
  };

  function add(n: number, data: unknown = "x") {
    const added = [];
    for (let i = 0; i < n; i++) added.push(appendEvent(db, "node-test", clock, { thread: "t1", type: "note", data }));
    return added;
  }

  function socket() {
    const sent: ServerFrame[] = [];
    const texts: string[] = [];
    let buffered = 0;
    let dropping = false;
    const fake = {
      data: { replay: null, behind: false } as LiveSocket,
      readyState: 1,
      closedWith: 0,
      send(text: string) {
        if (dropping) return 0;
        sent.push(JSON.parse(text));
        texts.push(text);
        buffered += text.length;
        return -1;
      },
      getBufferedAmount: () => buffered,
      close(code: number) {
        fake.readyState = 3;
        fake.closedWith = code;
        live.websocket.close?.(ws, code, "");
      },
    };
    const ws = fake as unknown as ServerWebSocket<LiveSocket>;
    const hello = () => live.websocket.message?.(ws, JSON.stringify({ type: "hello", after: 0 }));
    const drain = () => {
      buffered = 0;
      live.websocket.drain?.(ws);
    };
    const drop = () => (dropping = true);
    const backUp = () => (buffered = highWaterMark + 1);
    const say = (frame: unknown) => live.websocket.message?.(ws, JSON.stringify(frame));
    return { fake, sent, texts, hello, drain, drop, backUp, say, buffered: () => buffered };
  }

  return { db, bus, clock, live, add, socket, snapshots, subscribers: () => subscribers };
}

const cursorsOf = (frames: ServerFrame[]) => frames.flatMap((f) => (f.type === "event" ? [f.event.cursor] : []));
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

test("a replay waits for drain whenever the socket backs up, and sends each event once", () => {
  const desk = bareLive();
  desk.add(3000);
  const s = desk.socket();
  s.hello();
  let drains = 0;
  while (s.sent.at(-1)?.type !== "synced") {
    expect(s.buffered()).toBeLessThan(65 * 1024);
    s.drain();
    drains++;
  }
  expect(drains).toBeGreaterThan(5);
  expect(cursorsOf(s.sent)).toEqual(upTo(3000));
  expect(s.sent.at(-1)).toEqual({ type: "synced", cursor: 3000 });

  desk.bus.publish({ type: "live.text", thread: "t1", executionId: "x1", delta: "hi" });
  expect(s.sent.at(-1)?.type).toBe("live.text");
});

test("events appended between drains arrive once, and so do those after the subscription", () => {
  const desk = bareLive();
  let appended = 0;
  const publishNew = (n: number) => {
    for (const event of desk.add(n)) desk.bus.publish({ type: "event", event });
    appended += n;
  };
  desk.add(1000);
  appended = 1000;
  const s = desk.socket();
  s.hello();
  publishNew(50);
  while (!s.sent.some((f) => f.type === "synced")) {
    s.drain();
    publishNew(1);
  }
  publishNew(3);
  expect(cursorsOf(s.sent)).toEqual(upTo(appended));
});

test("a dropped frame closes the socket so the client replays from its cursor", () => {
  const desk = bareLive();
  expect(desk.live.websocket.backpressureLimit).toBe(16 * 1024 * 1024);
  expect(desk.live.websocket.closeOnBackpressureLimit).toBe(true);
  const live = desk.socket();
  live.hello();
  live.drop();
  desk.bus.publish({ type: "live.text", thread: "t1", executionId: "x1", delta: "hi" });
  expect(live.fake.closedWith).toBe(1013);
  expect(desk.subscribers()).toBe(0);

  desk.add(10);
  const replaying = desk.socket();
  replaying.drop();
  replaying.hello();
  expect(replaying.fake.closedWith).toBe(1013);
  expect(desk.subscribers()).toBe(0);
});

test("a log past Bun's 16 MB queue limit arrives in full through a real socket", async () => {
  const desk = bareLive();
  desk.add(70, "x".repeat(256 * 1024));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: { "/api/live": desk.live.upgrade },
    websocket: desk.live.websocket,
    fetch: () => new Response("Not found", { status: 404 }),
  });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/live`);
  const frames: ServerFrame[] = [];
  let closed = false;
  ws.onmessage = (e) => frames.push(JSON.parse(e.data as string));
  ws.onclose = () => (closed = true);
  await new Promise((resolve) => (ws.onopen = resolve));
  ws.send(JSON.stringify({ type: "hello", after: 0 }));
  for (let i = 0; i < 400 && !closed && frames.at(-1)?.type !== "synced"; i++) await Bun.sleep(25);
  ws.close();
  server.stop(true);
  expect(cursorsOf(frames)).toEqual(upTo(70));
  expect(frames.at(-1)).toEqual({ type: "synced", cursor: 70 });
});

test("four tabs share one subscription, and each frame is encoded once", () => {
  const desk = bareLive();
  const tabs = [desk.socket(), desk.socket(), desk.socket(), desk.socket()];
  for (const tab of tabs) tab.hello();
  expect(desk.subscribers()).toBe(1);

  const stringify = spyOn(JSON, "stringify");
  desk.bus.publish({ type: "live.text", thread: "t1", executionId: "x1", delta: "hi" });
  expect(stringify).toHaveBeenCalledTimes(1);
  stringify.mockRestore();
  const texts = tabs.map((tab) => tab.texts.at(-1));
  expect(new Set(texts).size).toBe(1);

  for (const tab of tabs) tab.fake.close(1000);
  expect(desk.subscribers()).toBe(0);
});

test("a backed-up tab skips deltas, never durable events, and catches up with a snapshot at drain", () => {
  const desk = bareLive();
  const [slow, quick] = [desk.socket(), desk.socket()];
  slow.hello();
  quick.hello();
  slow.backUp();
  const delta = (text: string) => desk.bus.publish({ type: "live.text", thread: "t1", executionId: "x1", delta: text });
  delta("a");
  for (const event of desk.add(1)) desk.bus.publish({ type: "event", event });
  delta("b");
  desk.snapshots.push({ type: "live.snapshot", thread: "t1", executionId: "x1", text: "ab" });
  slow.drain();
  delta("c");

  const shapesAfterSync = (frames: ServerFrame[]) => shapes(frames.slice(frames.findIndex((f) => f.type === "synced") + 1));
  expect(shapesAfterSync(quick.sent)).toEqual(["live.text", "event 1", "live.text", "live.text"]);
  expect(shapesAfterSync(slow.sent)).toEqual(["event 1", "live.snapshot", "live.text"]);
  expect(slow.sent.at(-2)).toEqual({ type: "live.snapshot", thread: "t1", executionId: "x1", text: "ab" });
});

// Closing a socket runs its close handler at once. When the closing tab was the
// last one typing in a chat, the lapse wakes a held message, which appends and
// publishes again. Done inside the loop, that next event would reach the
// remaining tabs before the one being sent, and the browser drops the older one.
test("a tab dropped mid-broadcast does not reorder events for the other tabs", () => {
  let onLapse = (_thread: string) => {};
  const desk = bareLive(undefined, createTyping((thread) => onLapse(thread)));
  const publishNew = () => {
    for (const event of desk.add(1)) desk.bus.publish({ type: "event", event });
  };
  onLapse = publishNew;
  const [slow, other] = [desk.socket(), desk.socket()];
  slow.hello();
  other.hello();
  const slowWs = slow.fake as unknown as ServerWebSocket<LiveSocket>;
  desk.live.websocket.message?.(slowWs, JSON.stringify({ type: "typing", thread: "t2" }));
  slow.drop();
  publishNew();
  expect(slow.fake.closedWith).toBe(1013);
  expect(cursorsOf(other.sent)).toEqual([1, 2]);
});

// The live handler with a real guard on a clock the test moves, and sockets
// upgraded the way Bun would, handed back before `open` has run.
function sessionLive() {
  const db = new Database(":memory:", { strict: true });
  migrate(db, [...coreMigrations, ...guardMigrations]);
  let now = Date.parse("2026-12-01T10:00:00.000Z");
  const guard = createGuard({ port: 4141, db, now: () => now });
  const timers: { at: number; ms: number; run: () => void; done: boolean }[] = [];
  const after = (ms: number, run: () => void) => {
    const timer = { at: now + ms, ms, run, done: false };
    timers.push(timer);
    return () => void (timer.done = true);
  };
  const replies = { snapshots: () => [] } as unknown as Replies;
  const live = createLive({ db, node: "node-test", clock: createClock(), bus: createBus(), replies, guard, now: () => now, after });
  const origin = "http://127.0.0.1:4141";
  const headers = { host: "127.0.0.1:4141", origin, upgrade: "websocket", ...signedInHeaders(4141, guard.redeem(guard.setupCode)!) };

  function upgraded() {
    const fake = {
      data: null as unknown as LiveSocket,
      closedWith: 0,
      close(code: number) {
        fake.closedWith = code;
        live.websocket.close?.(ws, code, "");
      },
    };
    const ws = fake as unknown as ServerWebSocket<LiveSocket>;
    const server = { upgrade: (_req: Request, opts: { data: LiveSocket }) => ((fake.data = opts.data), true) };
    const refused = live.upgrade(new Request(`${origin}/api/live`, { headers }), server as unknown as Server<LiveSocket>);
    expect(refused).toBeUndefined();
    return { fake, open: () => live.websocket.open?.(ws) };
  }

  // Moves the clock, then runs each timer that came due, as the runtime would.
  function advance(ms: number) {
    now += ms;
    const isDue = (timer: (typeof timers)[number]) => !timer.done && timer.at <= now;
    for (let due = timers.find(isDue); due; due = timers.find(isDue)) {
      due.done = true;
      due.run();
    }
  }

  return { guard, timers, upgraded, advance };
}

const DAY_MS = 24 * 60 * 60 * 1000;

test("a socket whose session is revoked between the guard and open is closed with 4401", () => {
  const desk = sessionLive();
  const [kept, late] = [desk.upgraded(), desk.upgraded()];
  kept.open();
  expect(kept.fake.closedWith).toBe(0);

  desk.guard.revoke("all");
  expect(kept.fake.closedWith).toBe(4401);
  late.open();
  expect(late.fake.closedWith).toBe(4401);
});

// A timer set for the whole 30 days would fire at once (delays over 2^31-1 ms
// do), and the browser would reconnect in a loop.
test("a socket opened with 30 days left outlives its first timer and closes when the session ends", () => {
  const desk = sessionLive();
  const s = desk.upgraded();
  s.open();
  expect(desk.timers.map((timer) => timer.ms)).toEqual([DAY_MS]);
  for (let day = 1; day <= 29; day++) desk.advance(DAY_MS);
  expect(desk.timers).toHaveLength(30);
  desk.advance(DAY_MS - 1);
  expect(s.fake.closedWith).toBe(0);
  desk.advance(1);
  expect(s.fake.closedWith).toBe(4401);
  expect(Math.max(...desk.timers.map((timer) => timer.ms))).toBe(DAY_MS);
});

test("a socket that closes takes its expiry timer with it", () => {
  const desk = sessionLive();
  const s = desk.upgraded();
  s.open();
  s.fake.close(1000);
  expect(desk.timers.map((timer) => timer.done)).toEqual([true]);
});

// YOLO turns off in a chat no tab shows. Each tab's frame replaces only its
// own list. A pane holds any number of chat tabs, so a frame of hundreds is
// kept, and only one over 1,000 chats is ignored, as any malformed frame is.
test("the open frame is kept per connection, and an oversized one is ignored", () => {
  const timers: (() => void)[] = [];
  const after = (_ms: number, run: () => void) => (timers.push(run), () => {});
  const desk = bareLive(undefined, undefined, after);
  const [a, b] = [desk.socket(), desk.socket()];
  a.say({ type: "open", threads: ["t1"] });
  b.say({ type: "open", threads: ["t2"] });
  const on = appendEvent(desk.db, "node-test", desk.clock, { thread: "t1", type: "perm.mode_changed", data: { mode: "yolo", by: "owner", capTokens: 1000 } });
  desk.bus.publish({ type: "event", event: on });
  expect(timers).toHaveLength(0);

  const others = (count: number) => Array.from({ length: count }, (_, i) => `x${i}`);
  b.say({ type: "open", threads: ["t1", ...others(300)] });
  a.fake.close(1000);
  expect(timers).toHaveLength(0);

  b.say({ type: "open", threads: ["t2", ...others(999)] });
  b.say({ type: "open", threads: ["t1", ...others(1000)] });
  expect(timers).toHaveLength(1);
  timers[0]!();
  expect(threadMode(desk.db, "t1").mode).toBe("default");
});
