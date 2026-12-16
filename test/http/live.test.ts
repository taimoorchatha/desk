import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendEvent } from "../../src/store/events.ts";
import type { ServerFrame } from "../../src/types.ts";
import { startDesk } from "./server.ts";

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
