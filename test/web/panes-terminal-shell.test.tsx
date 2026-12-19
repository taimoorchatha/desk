import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { type Item, type Layout, leaves, minimizePane } from "../../src/web/packages/panes/layout.ts";
import { type DeskPackage, packageDefinition, putBack, register, registeredIds, unregister } from "../../src/web/slots.tsx";
import { connectLive } from "../../src/web/socket.ts";
import { createStore, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const saved = new Map<string, string>();
const realFetch = globalThis.fetch;
beforeEach(() => {
  saved.clear();
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  // A terminal in focus leaves no chat for the URL, so the shell clears the hash.
  (globalThis as any).history = { replaceState() {} };
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
});
// Stands in for the terminal package, which draws the panel of kind "terminal".
const fakeTerminal = { id: "fake-terminal", slots: { panel: { kind: "terminal", render: (p: any) => <p>shell {p.id} in {p.folder}</p> } } };
// The real terminal package, turned on by any test file that loads desk's
// package list, is set aside while the stand-in draws.
let realTerminal: DeskPackage | undefined;
beforeAll(() => {
  if (registeredIds().includes("terminal")) realTerminal = packageDefinition("terminal");
  unregister("terminal");
  register(fakeTerminal);
});
afterAll(() => {
  unregister("fake-terminal");
  if (realTerminal) putBack(realTerminal);
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).history;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

function storeWithChat(thread: string): Store {
  const store = createStore();
  const data = { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" };
  store.apply({ type: "event", event: { id: "e1", origin: "n", originSeq: 1, thread, type: "thread.created", v: 1, at: "1", epoch: 0, data, cursor: 1 } });
  return store;
}

const chat = (thread: string): Item => ({ kind: "chat", thread });
const terminal: Item = { kind: "terminal", id: "a1", folder: "/work/desk" };
const leaf = (id: string, ...tabs: Item[]) => ({ type: "leaf" as const, id, tabs, active: 0 });

// A chat's pane above a terminal's pane, the terminal's focused.
function chatAboveTerminal(): Layout {
  const root = { type: "split" as const, id: "s", direction: "column" as const, ratio: 0.65, first: leaf("c", chat("t1")), second: leaf("x", terminal) };
  return { root, main: "c", focused: "x" };
}

test("a terminal tab shows its folder and its panel comes from the terminal package", () => {
  saved.set("desk.panes", JSON.stringify(chatAboveTerminal()));
  const html = renderToStaticMarkup(<App store={storeWithChat("t1")} />);
  expect(html).toContain(">&gt;_ desk</button>");
  expect(html).toContain('aria-label="Close terminal desk"');
  expect(html).toContain("shell a1 in /work/desk");
  expect(html).toContain("Title t1");
});

test("a package can say the words on a terminal's tab; the shell passes the tab's id, folder and folder name", () => {
  const titled = { id: "titled", slots: { "tab.label": { kind: "terminal", render: (p: any) => <>{`${p.id}|${p.folder}|${p.name}`}</> } } };
  register(titled);
  try {
    saved.set("desk.panes", JSON.stringify(chatAboveTerminal()));
    const html = renderToStaticMarkup(<App store={storeWithChat("t1")} />);
    expect(html).toContain(">a1|/work/desk|desk</button>");
    expect(html).not.toContain("&gt;_ desk</button>");
  } finally {
    unregister("titled");
  }
});

test("only chats go in the open frame, and closing a terminal tab leaves the chat", async () => {
  const sent: string[] = [];
  class FakeSocket {
    onopen?: () => void;
    onmessage?: (message: { data: string }) => void;
    send(frame: string) {
      sent.push(frame);
    }
    close() {}
  }
  const realWebSocket = globalThis.WebSocket;
  let socket: FakeSocket | undefined;
  globalThis.WebSocket = class extends FakeSocket {
    constructor() {
      super();
      socket = this;
    }
  } as unknown as typeof WebSocket;
  const store = storeWithChat("t1");
  const live = connectLive("ws://x/api/live", store);
  socket!.onopen!();
  saved.set("desk.panes", JSON.stringify(chatAboveTerminal()));

  const dom = installDom();
  (document as any).querySelector = () => null;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    expect(sent.filter((frame) => frame.includes('"open"'))).toEqual(['{"type":"open","threads":["t1"]}']);

    const close = findByLabel(dom.container, "Close terminal desk");
    await act(async () => close[Object.keys(close).find((key) => key.startsWith("__reactProps"))!].onClick());
    const after: Layout = JSON.parse(saved.get("desk.panes")!);
    expect(leaves(after.root).map((each) => each.tabs)).toEqual([[chat("t1")]]);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
    live.close();
    globalThis.WebSocket = realWebSocket;
  }
});

function findByLabel(root: any, label: string): any {
  if (root.attributes?.["aria-label"] === label) return root;
  for (const child of root.childNodes ?? []) {
    const found = findByLabel(child, label);
    if (found) return found;
  }
  return null;
}

test("a minimized terminal pane is a bar named for its folder", () => {
  const layout = minimizePane(chatAboveTerminal(), "x");
  saved.set("desk.panes", JSON.stringify({ ...layout, focused: "c" }));
  const html = renderToStaticMarkup(<App store={storeWithChat("t1")} />);
  expect(html).toMatch(/class="pane-bar [^"]*" aria-label="Restore terminal desk"[^>]*><span class="pane-bar-title">&gt;_ desk</);
});

test("a terminal tab shows that the terminal is off when no package draws it", () => {
  unregister("fake-terminal");
  saved.set("desk.panes", JSON.stringify(chatAboveTerminal()));
  const html = renderToStaticMarkup(<App store={storeWithChat("t1")} />);
  register(fakeTerminal);
  expect(html).toContain("The terminal is off.");
});

test("a terminal in focus keeps the chat's URL, and Back to a bare URL puts the focused chat's back", async () => {
  const replaced: string[] = [];
  (globalThis as any).history = { replaceState: (_: unknown, __: string, url: string) => replaced.push(url) };
  saved.set("desk.panes", JSON.stringify(chatAboveTerminal()));

  const dom = installDom();
  (document as any).querySelector = () => null;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={storeWithChat("t1")} />));
    expect(replaced).toEqual([]);

    // Focus is on the terminal, so the URL is left alone.
    (globalThis as any).location.hash = "";
    await act(async () => void globalThis.dispatchEvent(new Event("hashchange")));
    expect(replaced).toEqual([]);

    // With the chat focused, a bare URL gets the chat's name back.
    saved.set("desk.panes", JSON.stringify({ ...chatAboveTerminal(), focused: "c" }));
    await act(async () => root.unmount());
    const second = createRoot(dom.container);
    (globalThis as any).location.hash = "#t-t1";
    await act(async () => second.render(<App store={storeWithChat("t1")} />));
    (globalThis as any).location.hash = "";
    await act(async () => void globalThis.dispatchEvent(new Event("hashchange")));
    expect(replaced).toEqual(["/#t-t1"]);
    await act(async () => second.unmount());
  } finally {
    dom.uninstall();
  }
});
