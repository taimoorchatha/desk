// One tab per chat (#107): every way of opening a chat that is already open,
// in a minimized pane too, focuses the tab it is in and opens nothing new.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { activeThread, EMPTY_LAYOUT, itemKey, leaves, minimizePane, openBeside, openThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { createStore, openThreadFrom, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at: String(cursor).padStart(13, "0"), epoch: 0, data, cursor };
}
const created = (title: string, more = {}) => ({ title, model: "m", effort: "medium", system: "s", ...more });

// Chat t1 with its branch t2, and chats x and y, as the socket replays them.
function replay(store: Store) {
  cursor = 0;
  store.apply({ type: "event", event: event("t1", "thread.created", created("Trip")) });
  store.apply({ type: "event", event: event("t1", "msg.user", { text: "Plan it", clientId: "c1" }) });
  const branch = { chat: "t1", from: "t1", after: "e2", through: "e2", how: "after" };
  store.apply({ type: "event", event: event("t2", "thread.created", created("Ferry", { branch })) });
  store.apply({ type: "event", event: event("x", "thread.created", created("Other")) });
  store.apply({ type: "event", event: event("y", "thread.created", created("Third")) });
  store.apply({ type: "synced", cursor });
}

function storeOf(): Store {
  const store = createStore();
  replay(store);
  return store;
}

// x and the branch t2 share the left pane, minimized; y has the right one, focused.
function startLayout(): Layout {
  const layout = openBeside(openThread(openThread(EMPTY_LAYOUT, "x"), "t2"), "y");
  return minimizePane(layout, layout.main);
}

const saved = new Map<string, string>();
const realFetch = globalThis.fetch;
let hits: unknown[] = [];
beforeEach(() => {
  saved.clear();
  hits = [];
  globalThis.fetch = (async (url: string) => {
    // Search answers chats by title, then messages (SEARCH).
    if (url.startsWith("/api/search")) return Response.json({ titles: [], messages: hits });
    return new Response("{}", { status: url === "/api/status" ? 500 : 200 });
  }) as unknown as typeof fetch;
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "#t-y", pathname: "/", search: "" };
  (globalThis as any).history = { replaceState() {}, pushState() {} };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of ["location", "localStorage", "matchMedia", "history"]) delete (globalThis as any)[name];
});

const savedLayout = (): Layout => JSON.parse(saved.get("desk.panes")!);
const tabsOf = (layout: Layout) => leaves(layout.root).flatMap((leaf) => leaf.tabs.map(itemKey));
const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(match: (node: any) => boolean, at: any): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(match, child);
    if (found) return found;
  }
}
const click = (mods: { metaKey?: boolean } = {}) => ({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods, defaultPrevented: false, preventDefault() {} });

// The page in the fake DOM, with the click listener the shell puts on the document.
async function mounted(check: (page: { container: any; clickLink: (href: string, mods?: { metaKey?: boolean }) => boolean }) => Promise<void>) {
  saved.set("desk.panes", JSON.stringify(startLayout()));
  const dom = installDom();
  const onClicks: ((e: unknown) => void)[] = [];
  (document as any).addEventListener = (type: string, listener: (e: unknown) => void) => type === "click" && onClicks.push(listener);
  (document as any).querySelector = () => null;
  const clickLink = (href: string, mods = {}) => {
    const link = { getAttribute: () => href };
    const e = { ...click(mods), target: { closest: (selector: string) => (selector === 'a[href^="#t-"]' ? link : null) } };
    e.preventDefault = () => void (e.defaultPrevented = true);
    for (const listener of onClicks) listener(e);
    return e.defaultPrevented;
  };
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={storeOf()} />));
    await check({ container: dom.container, clickLink });
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

// The left pane opened again and took focus, showing `thread` in the tab
// that held t2, with no tab added.
function expectChatTabFocused(thread: string) {
  const layout = savedLayout();
  const left = leaves(layout.root)[0]!;
  expect(left.minimized).toBe(false);
  expect(layout.focused).toBe(left.id);
  expect(activeThread(layout)).toBe(thread);
  expect(tabsOf(layout)).toEqual(["x", thread, "y"]);
}

test("the sidebar's row for an open chat focuses its tab in a minimized pane", async () => {
  await mounted(async ({ container }) => {
    const row = find((node) => node.tagName === "a" && node.attributes.href === "#t-t1" && node.textContent.includes("Trip"), container);
    await act(async () => reactProps(row).onClick(click()));
    expectChatTabFocused("t1");
  });
});

test("a search hit in an open chat focuses its tab", async () => {
  hits = [{ thread: "t1", eventId: "e2", cursor: 2, at: 0, snippet: "Plan it" }];
  await mounted(async ({ container }) => {
    const box = find((node) => node.tagName === "input" && node.attributes["aria-label"] === "Search threads", container);
    await act(async () => reactProps(box).onChange({ target: { value: "plan" } }));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 300))));
    const hit = find((node) => node.tagName === "a" && node.textContent.includes("Plan it"), container);
    await act(async () => reactProps(hit).onClick(click()));
    expectChatTabFocused("t1");
  });
});

// A chat link, a card's Open, a notice's link: plain anchors to #t-<id>.
test("a link to an open chat focuses its tab, even when the URL already names it", async () => {
  await mounted(async ({ clickLink }) => {
    // Set without a hashchange, as when a terminal took focus from t2.
    location.hash = "#t-t2";
    let wasTaken = false;
    await act(async () => void (wasTaken = clickLink("#t-t2")));
    expect(wasTaken).toBe(true);
    expectChatTabFocused("t2");
  });
});

test("a link to another branch of an open chat shows it in that chat's tab, and a screen reader hears the move", async () => {
  await mounted(async ({ container, clickLink }) => {
    const announcer = () => find((node) => node.attributes?.class === "pane-announcer", container).textContent;
    expect(announcer()).toBe("Pane 2 of 2 focused: Third");
    await act(async () => void clickLink("#t-t1"));
    expectChatTabFocused("t1");
    expect(announcer()).toBe("Pane 1 of 2 focused: Trip");
  });
});

test("Mod+click on a link opens the chat beside, moving its tab rather than copying it", async () => {
  await mounted(async ({ clickLink }) => {
    await act(async () => void clickLink("#t-x", { metaKey: true }));
    const layout = savedLayout();
    expect(tabsOf(layout).filter((key) => key === "x")).toEqual(["x"]);
    expect(leaves(layout.root)).toHaveLength(3);
    expect(activeThread(layout)).toBe("x");
  });
});

// Continue, the palette's New thread and Back all set the URL.
test("a URL naming an open chat focuses its tab", async () => {
  await mounted(async () => {
    location.hash = "#t-t1";
    await act(async () => void window.dispatchEvent(new Event("hashchange")));
    expectChatTabFocused("t1");
  });
});

// The branch mark in the sidebar and the branch keys ask through openThreadFrom.
test("a package asking to show an open chat, from no tab, focuses its tab", async () => {
  await mounted(async () => {
    await act(async () => openThreadFrom({ from: "", thread: "t2", beside: false }));
    expectChatTabFocused("t2");
  });
});

test("a package asking to show a chat beside moves its tab, never copies it", async () => {
  await mounted(async () => {
    await act(async () => openThreadFrom({ from: "", thread: "t2", beside: true }));
    const layout = savedLayout();
    expect(tabsOf(layout).filter((key) => key === "t2")).toEqual(["t2"]);
    expect(activeThread(layout)).toBe("t2");
  });
});

// main.tsx renders the page before the socket's replay arrives, so on load no
// thread knows its chat yet. A URL naming t1 while the saved layout shows its
// branch t2 (a pasted link, a middle-click, a reload) still ends with one tab.
test("a page loaded on a URL naming a branch of a chat open on another keeps one tab once the replay arrives", async () => {
  saved.set("desk.panes", JSON.stringify(openThread(EMPTY_LAYOUT, "t2")));
  location.hash = "#t-t1";
  const dom = installDom();
  (document as any).querySelector = () => null;
  try {
    const { createRoot } = await import("react-dom/client");
    const store = createStore();
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await act(async () => replay(store));
    expect(tabsOf(savedLayout())).toEqual(["t1"]);
    expect(activeThread(savedLayout())).toBe("t1");
    expect(location.hash).toBe("#t-t1");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

// An imported record continued in place (#127) is its chat's: a search hit
// or a link to the record, while the chat has a tab, leaves no record tab.
test("opening a record continued in place while its chat has a tab ends with that one tab", async () => {
  saved.set("desk.panes", JSON.stringify(openThread(EMPTY_LAYOUT, "k")));
  location.hash = "#t-k";
  const dom = installDom();
  (document as any).querySelector = () => null;
  const store = createStore();
  const imported = { source: "codex", id: "r1", batch: "b1", createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z", format: 1 };
  cursor = 0;
  store.apply({ type: "event", event: event("r1", "thread.created", created("Fix the flaky test", { kind: "imported", provider: "imported", imported })) });
  store.apply({ type: "event", event: event("r1", "import.complete", { messages: 1, hash: "h" }) });
  store.apply({ type: "event", event: event("k", "thread.created", created("Fix the flaky test", { continues: { record: "r1", through: "m1", how: "whole", inPlace: true } })) });
  store.apply({ type: "synced", cursor });
  const answer = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/imports/records/r1/messages")) return Response.json({ messages: [], previous: null, through: null });
    return answer(url, init);
  }) as typeof fetch;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    location.hash = "#t-r1";
    await act(async () => void window.dispatchEvent(new Event("hashchange")));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
    expect(tabsOf(savedLayout())).toEqual(["k"]);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});
