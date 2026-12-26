import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { ReconnectingBanner } from "../../src/web/packages/connect.tsx";
import { connectLive, liveSocketUrl, signedOutReason, signingOutHere, useSignedOut } from "../../src/web/socket.ts";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

// A stand-in for the browser WebSocket: records what is sent and lets the
// test drive open, message and close by hand.
class FakeSocket {
  static all: FakeSocket[] = [];
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (message: { data: string }) => void;
  onclose?: (event: { code: number; reason: string }) => void;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.onclose?.({ code: 1000, reason: "" });
  }
  // A dropped connection, as the browser reports one.
  drop(code = 1006, reason = "") {
    this.onclose?.({ code, reason });
  }
}

const realWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;
// By default desk can't be reached, as when it is down between reconnects.
beforeEach(() => {
  FakeSocket.all = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.WebSocket = realWebSocket;
  globalThis.fetch = realFetch;
});

// /api/status answers with this, and the test sees each time it was asked.
function statusAnswers(status: number, text = "") {
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    return new Response(text, { status });
  }) as typeof fetch;
  return asked;
}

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
  first.drop();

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
  FakeSocket.all[0]!.drop();
  await wait(10);
  expect(FakeSocket.all.length).toBe(2);

  FakeSocket.all[1]!.drop();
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

test("a 4401 close asks /api/status, stops reconnecting on 401, and keeps why", async () => {
  const asked = statusAnswers(401, "Unauthorized");
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  FakeSocket.all[0]!.onopen?.();
  FakeSocket.all[0]!.drop(4401);
  await wait(20);
  expect(asked).toEqual(["/api/status"]);
  expect(FakeSocket.all.length).toBe(1);
  expect(signedOutReason(store)).toBe("revoked");
  live.close();
});

// On day 30 the cookie ends with the session, so /api/status hears no cookie
// and says only "Unauthorized"; the close reason is what knows it expired.
test("a 4401 close says the 30 days ended when the socket closed for expiry", async () => {
  statusAnswers(401, "Unauthorized");
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  FakeSocket.all[0]!.onopen?.();
  FakeSocket.all[0]!.drop(4401, "Session expired");
  await wait(20);
  expect(signedOutReason(store)).toBe("expired");
  live.close();
});

test("a 4401 close after this page signed itself out says so", async () => {
  statusAnswers(401, "Unauthorized");
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  signingOutHere(store, true);
  FakeSocket.all[0]!.drop(4401);
  await wait(20);
  expect(signedOutReason(store)).toBe("you-signed-out");
  live.close();
});

// A link opened in another tab replaces the session this socket was opened with.
test("a 4401 close reconnects when the browser is still signed in", async () => {
  statusAnswers(200, "{}");
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  FakeSocket.all[0]!.drop(4401);
  await wait(20);
  expect(FakeSocket.all.length).toBe(2);
  expect(signedOutReason(store)).toBe(null);
  live.close();
});

test("other closes of an open socket never ask /api/status", async () => {
  const asked = statusAnswers(401);
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  FakeSocket.all[0]!.onopen?.();
  FakeSocket.all[0]!.drop();
  await wait(10);
  expect(asked).toEqual([]);
  expect(FakeSocket.all.length).toBe(2);
  live.close();
});

// A refused upgrade carries no close reason, so only /api/status can tell.
test("a close before open says the 30 days ended when /api/status says so", async () => {
  statusAnswers(401, "Session expired");
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  FakeSocket.all[0]!.drop();
  await wait(20);
  expect(signedOutReason(store)).toBe("expired");
  live.close();
});

// The browser reports a refused upgrade as 1006 before open: the session ended
// while desk was down, or the page loaded with none.
test("a socket that closes before it opens asks /api/status and stops on 401", async () => {
  const asked = statusAnswers(401, "Unauthorized");
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  FakeSocket.all[0]!.drop();
  await wait(20);
  expect(asked).toEqual(["/api/status"]);
  expect(FakeSocket.all.length).toBe(1);
  expect(signedOutReason(store)).toBe("revoked");
  live.close();
});

test("a socket that closes before it opens keeps retrying while desk can't be reached", async () => {
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  FakeSocket.all[0]!.drop();
  await wait(20);
  FakeSocket.all[1]!.drop();
  await wait(20);
  expect(FakeSocket.all.length).toBe(3);
  expect(signedOutReason(store)).toBe(null);
  live.close();
});

test("useSignedOut renders again when the session ends", async () => {
  statusAnswers(401, "Unauthorized");
  const store = createStore();
  const live = connectLive("ws://x/api/live", store);
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  const Reason = () => useSignedOut(store) ?? "signed in";
  await act(async () => root.render(createElement(Reason)));
  expect(dom.container.textContent).toBe("signed in");
  await act(async () => {
    FakeSocket.all[0]!.drop(4401);
    await wait(20);
  });
  expect(dom.container.textContent).toBe("revoked");
  await act(async () => root.unmount());
  dom.uninstall();
  live.close();
});

test("the connection is connecting on open, live at sync, and lost while waiting to retry", async () => {
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  const first = FakeSocket.all[0]!;
  first.onopen?.();
  expect(store.get().connection).toBe("connecting");
  first.onmessage?.({ data: JSON.stringify({ type: "synced", cursor: 3 }) });
  expect(store.get().connection).toBe("live");
  first.drop();
  expect(store.get().connection).toBe("lost");

  // Failed attempts while desk is down keep it lost; only an open moves it on.
  await wait(20);
  FakeSocket.all[1]!.drop();
  await wait(20);
  expect(store.get().connection).toBe("lost");
  FakeSocket.all[2]!.onopen?.();
  expect(store.get().connection).toBe("connecting");
  live.close();
});

test("a 4401 close that ends in signing out never makes the connection lost", async () => {
  statusAnswers(401, "Unauthorized");
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  FakeSocket.all[0]!.onopen?.();
  FakeSocket.all[0]!.onmessage?.({ data: JSON.stringify({ type: "synced", cursor: 0 }) });
  FakeSocket.all[0]!.drop(4401);
  await wait(20);
  expect(signedOutReason(store)).toBe("revoked");
  expect(store.get().connection).toBe("live");
  live.close();
});

test("a 4401 close from a browser still signed in is lost until it reconnects", async () => {
  statusAnswers(200, "{}");
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  FakeSocket.all[0]!.onopen?.();
  FakeSocket.all[0]!.drop(4401);
  await wait(20);
  expect(store.get().connection).toBe("lost");
  live.close();
});

// desk was down, so the connection was lost, and came back without this
// browser's session: the signed-out page explains it, not "Reconnecting".
test("no Reconnecting banner once desk says this browser is signed out", async () => {
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(createElement(ReconnectingBanner, { store })));
  await act(async () => {
    FakeSocket.all[0]!.drop();
    await wait(1100);
  });
  expect(dom.container.textContent).toBe("Reconnecting to desk…");
  statusAnswers(401, "Unauthorized");
  await act(async () => {
    FakeSocket.all.at(-1)!.drop();
    await wait(20);
  });
  expect(signedOutReason(store)).toBe("revoked");
  expect(dom.container.textContent).toBe("");
  await act(async () => root.unmount());
  dom.uninstall();
  live.close();
});

test("the live socket follows the page's scheme: wss under https, ws under http", () => {
  expect(liveSocketUrl({ protocol: "https:", host: "desk.example.com" })).toBe("wss://desk.example.com/api/live");
  expect(liveSocketUrl({ protocol: "http:", host: "127.0.0.1:4141" })).toBe("ws://127.0.0.1:4141/api/live");
});
