import { afterEach, beforeEach, expect, test } from "bun:test";
import { connectLive } from "../../src/web/socket.ts";
import { createStore } from "../../src/web/store.ts";

// A stand-in for the browser WebSocket: records what is sent and lets the
// test drive open, message and close by hand.
class FakeSocket {
  static all: FakeSocket[] = [];
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (message: { data: string }) => void;
  onclose?: () => void;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.onclose?.();
  }
}

const realWebSocket = globalThis.WebSocket;
beforeEach(() => {
  FakeSocket.all = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  globalThis.WebSocket = realWebSocket;
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("sends hello with the store's cursor and applies incoming frames", () => {
  const store = createStore();
  const live = connectLive("ws://x/api/live", store);
  const socket = FakeSocket.all[0]!;
  socket.onopen?.();
  expect(socket.sent).toEqual([JSON.stringify({ type: "hello", after: 0 })]);

  socket.onmessage?.({ data: JSON.stringify({ type: "synced", cursor: 7 }) });
  expect(store.get().cursor).toBe(7);
  live.close();
});

test("reconnects after a drop and resumes from the newer cursor", async () => {
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  const first = FakeSocket.all[0]!;
  first.onopen?.();
  first.onmessage?.({ data: JSON.stringify({ type: "synced", cursor: 12 }) });
  first.onclose?.();

  await wait(10);
  const second = FakeSocket.all[1]!;
  expect(second.url).toBe("ws://x/api/live");
  second.onopen?.();
  expect(second.sent).toEqual([JSON.stringify({ type: "hello", after: 12 })]);
  live.close();
});

test("close stops reconnecting", async () => {
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  live.close();
  await wait(10);
  expect(FakeSocket.all.length).toBe(1);
});

test("backoff grows with repeated failures", async () => {
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1, 30] });
  FakeSocket.all[0]!.onclose?.();
  await wait(10);
  expect(FakeSocket.all.length).toBe(2);

  FakeSocket.all[1]!.onclose?.();
  await wait(10);
  expect(FakeSocket.all.length).toBe(2);
  await wait(40);
  expect(FakeSocket.all.length).toBe(3);
  live.close();
});

test("typing sends a frame through the open socket at most every 3 s per chat, and nothing while closed", () => {
  const store = createStore();
  store.typed("a", 0);
  const live = connectLive("ws://x/api/live", store);
  const socket = FakeSocket.all[0]!;
  socket.onopen?.();
  store.typed("a", 1000);
  store.typed("a", 2000);
  store.typed("b", 2500);
  store.typed("a", 4000);
  const typing = socket.sent.slice(1).map((frame) => JSON.parse(frame));
  expect(typing).toEqual([
    { type: "typing", thread: "a" },
    { type: "typing", thread: "b" },
    { type: "typing", thread: "a" },
  ]);
  live.close();
  store.typed("b", 9000);
  expect(socket.sent.length).toBe(4);
});
