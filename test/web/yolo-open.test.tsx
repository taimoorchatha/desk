// The page tells desk which chats its panes show (docs/spec/yolo.md, YD2), so
// YOLO can end in a chat that no tab has.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { EMPTY_LAYOUT, openBeside, openThread } from "../../src/web/packages/panes/layout.ts";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { register, unregister } from "../../src/web/slots.tsx";
import { connectLive, showingChats } from "../../src/web/socket.ts";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";
import { event } from "./yolo-mount.tsx";

class FakeSocket {
  static all: FakeSocket[] = [];
  sent: any[] = [];
  onopen?: () => void;
  onclose?: (event: { code: number; reason: string }) => void;
  constructor() {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {}
}

const saved = new Map<string, string>();
const realWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;
beforeEach(() => {
  saved.clear();
  FakeSocket.all = [];
  const globals = globalThis as any;
  globals.WebSocket = FakeSocket;
  globals.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globals.localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  globals.location = { hash: "", pathname: "/", search: "" };
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
});
afterEach(() => {
  const globals = globalThis as any;
  globals.WebSocket = realWebSocket;
  globalThis.fetch = realFetch;
  for (const name of ["matchMedia", "localStorage", "location"]) delete globals[name];
});

const opens = (socket: FakeSocket) => socket.sent.filter((frame) => frame.type === "open").map((frame) => frame.threads);

test("the open frame follows hello, is sent again on a change, and not while the socket is down", () => {
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [0] });
  showingChats(store, ["t1"]);
  const [first] = FakeSocket.all;
  first!.onopen?.();
  expect(first!.sent.map((frame) => frame.type)).toEqual(["hello", "open"]);
  showingChats(store, ["t1", "t2"]);
  expect(opens(first!)).toEqual([["t1"], ["t1", "t2"]]);
  first!.sent.length = 0;
  first!.onclose?.({ code: 1006, reason: "" });
  showingChats(store, ["t2"]);
  expect(first!.sent).toEqual([]);
  live.close();
});

test("a reconnect says again what the panes show", async () => {
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [0] });
  showingChats(store, ["t1", "t2"]);
  FakeSocket.all[0]!.onopen?.();
  FakeSocket.all[0]!.onclose?.({ code: 1006, reason: "" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  FakeSocket.all[1]!.onopen?.();
  expect(opens(FakeSocket.all[1]!)).toEqual([["t1", "t2"]]);
  live.close();
});

test("with no panes shown yet, nothing is sent after hello", () => {
  const store = createStore();
  const live = connectLive("ws://x/api/live", store);
  FakeSocket.all[0]!.onopen?.();
  expect(FakeSocket.all[0]!.sent.map((frame) => frame.type)).toEqual(["hello"]);
  live.close();
});

test("the pane shell lists exactly the chats with a tab, and again when one closes", async () => {
  const store = createStore();
  for (const thread of ["t1", "t2", "t3"]) store.apply({ type: "event", event: event("thread.created", { title: thread, model: "m", effort: "medium", system: "s" }, thread) });
  saved.set("desk.panes", JSON.stringify(openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2")));
  const live = connectLive("ws://x/api/live", store);
  const socket = FakeSocket.all[0]!;
  socket.onopen?.();
  const dom = installDom();
  // Closing a tab moves focus to the next composer, which this page has none of.
  (document as any).querySelector = () => null;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<App store={store} />));
  expect(opens(socket)).toEqual([["t1", "t2"]]);

  const closeT2 = (node: any): any => (node.tagName === "button" && node.attributes["aria-label"] === "Close t2" ? node : node.childNodes?.map(closeT2).find(Boolean));
  const button = closeT2(dom.container);
  await act(async () => button[Object.keys(button).find((key) => key.startsWith("__reactProps"))!].onClick());
  expect(opens(socket)).toEqual([["t1", "t2"], ["t1"]]);
  // The focus move runs on a timer. Let it run on this page, or it fires in
  // the next test's page, which has no querySelector.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await act(async () => root.unmount());
  dom.uninstall();
  live.close();
});

test("with the panes package off, the one chat on screen is the one reported", async () => {
  const store = createStore();
  store.apply({ type: "event", event: event("thread.created", { title: "t1", model: "m", effort: "medium", system: "s" }, "t1") });
  (globalThis as any).location.hash = "#t-t1";
  const live = connectLive("ws://x/api/live", store);
  const socket = FakeSocket.all[0]!;
  socket.onopen?.();
  const panes = builtinPackages.find((each) => each.id === "panes")!;
  unregister("panes");
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  try {
    await act(async () => root.render(<App store={store} />));
    expect(opens(socket)).toEqual([["t1"]]);
  } finally {
    register(panes);
    await act(async () => root.unmount());
    dom.uninstall();
    live.close();
  }
});
