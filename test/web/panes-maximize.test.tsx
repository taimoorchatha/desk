import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { attachShell } from "../../src/web/packages/panes/keys.ts";
import { EMPTY_LAYOUT, openAt, openBeside, openThread, selectThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { createStore, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at: `${cursor}`, epoch: 0, data, cursor };
}

// A browser tab's history: entries, the one shown, and Back firing popstate after the call returns.
let entries: { state: unknown; url?: string }[] = [];
let at = 0;
const fakeHistory = {
  get state() {
    return entries[at]!.state;
  },
  pushState(state: unknown, _title: string, url?: string) {
    entries = [...entries.slice(0, at + 1), { state, url }];
    at += 1;
  },
  replaceState(state: unknown, _title: string, url?: string) {
    entries[at] = { state, url };
  },
  back() {
    at -= 1;
    queueMicrotask(() => window.dispatchEvent(new Event("popstate")));
  },
};

const saved = new Map<string, string>();
const posted: string[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  posted.length = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") posted.push(url);
    return new Response("{}", { status: url === "/api/status" ? 500 : 200 });
  }) as unknown as typeof fetch;
  saved.clear();
  entries = [{ state: null }];
  at = 0;
  (globalThis as any).matchMedia = (query: string) => ({ matches: query === "(max-width: 699px)", addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  (globalThis as any).history = fakeHistory;
});
afterEach(() => {
  attachShell(null);
  globalThis.fetch = realFetch;
  delete (globalThis as any).location;
  delete (globalThis as any).history;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
});

function storeWith(...threads: string[]): Store {
  const store = createStore();
  for (const thread of threads) store.apply({ type: "event", event: event(thread, "thread.created", { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "synced", cursor });
  return store;
}

// row(t1 | t2, t3), with t3 focused and expanded.
function twoPanes(): Layout {
  const split = openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2");
  return openAt(split, "t3", split.focused, "middle");
}

function find(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (match(node)) found.push(node);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}
const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
const row = (root: any, key: string) => find(root, (node) => node.attributes?.["data-row"] === key)[0];
const labelled = (root: any, label: string) => find(root, (node) => node.attributes?.["aria-label"] === label)[0];
const saying = (root: any, words: string) => find(root, (node) => node.tagName === "button" && node.textContent === words)[0];
const toggleOf = (root: any, key: string) => find(row(root, key), (node) => node.attributes?.class === "row-toggle")[0];
const isMaximized = (root: any, key: string) => row(root, key).attributes.class.includes("maximized");
const click = (node: any) => act(async () => propsOf(node).onClick());
const savedLayout = (): Layout => JSON.parse(saved.get("desk.panes")!);
const back = () => act(async () => fakeHistory.back());

async function mounted(layout: Layout, store: Store, check: (container: any, page: any) => Promise<void>) {
  saved.set("desk.panes", JSON.stringify(layout));
  const dom = installDom();
  (document as any).querySelector = () => null;
  const element = Object.getPrototypeOf(dom.container);
  element.getBoundingClientRect = () => ({ top: 0, bottom: 0 });
  // Enough of querySelector for the row to find its composer.
  element.querySelector = function (this: any, tag: string) {
    return find(this, (node) => node.tagName === tag)[0] ?? null;
  };
  // The app sits in a page beside other parts, as #root does in <body>.
  const page = dom.container;
  const beside = document.createElement("div");
  const root = document.createElement("div");
  page.appendChild(beside);
  page.appendChild(root);
  try {
    const { createRoot } = await import("react-dom/client");
    const reactRoot = createRoot(root);
    await act(async () => reactRoot.render(<App store={store} />));
    await check(root, { page, beside });
    await act(async () => reactRoot.unmount());
  } finally {
    delete element.getBoundingClientRect;
    delete element.querySelector;
    dom.uninstall();
  }
}

test("⤢ fills the screen with one row and pushes one history entry; Back pops it and puts the caret on the row's header", async () => {
  const layout = twoPanes();
  await mounted(layout, storeWith("t1", "t2", "t3"), async (container) => {
    expect(labelled(container, "Maximize Title t1")).toBeUndefined();
    await click(labelled(container, "Maximize Title t3"));
    expect(isMaximized(container, "t3")).toBe(true);
    expect(entries).toHaveLength(2);
    expect(at).toBe(1);
    expect(entries[1]).toEqual({ state: { deskListMaximized: "t3" }, url: "/#t-t3" });
    expect(find(container, (node) => node.attributes?.class === "list-frame maximized")).toHaveLength(1);
    // The others stay mounted, so drafts and scroll survive.
    expect(row(container, "t1")).toBeDefined();
    await back();
    expect(at).toBe(0);
    expect(isMaximized(container, "t3")).toBe(false);
    expect(document.activeElement).toBe(toggleOf(container, "t3"));
    expect(savedLayout()).toEqual(layout);
  });
});

test("‹ All goes back to the list and pops the entry, so Back never lands on a dead one", async () => {
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    await click(labelled(container, "Maximize Title t3"));
    const allButton = labelled(container, "Back to the list");
    expect(allButton.textContent).toBe("‹ All");
    await click(allButton);
    expect(isMaximized(container, "t3")).toBe(false);
    expect(at).toBe(0);
    expect(document.activeElement).toBe(toggleOf(container, "t3"));
  });
});

test("maximizing moves the caret to the row's composer, and only one row is maximized at a time", async () => {
  const layout = twoPanes();
  await mounted(layout, storeWith("t1", "t2", "t3"), async (container) => {
    await click(toggleOf(container, "t1"));
    await click(labelled(container, "Maximize Title t1"));
    expect(document.activeElement).toBe(find(row(container, "t1"), (node) => node.tagName === "textarea")[0]);
    // The ⋯ menu's Maximize on another row replaces the maximized one, and the entry with it.
    await click(saying(row(container, "t2"), "Maximize"));
    expect(isMaximized(container, "t2")).toBe(true);
    expect(isMaximized(container, "t1")).toBe(false);
    expect(entries).toHaveLength(2);
    expect(entries[1]!.state).toEqual({ deskListMaximized: "t2" });
    expect(savedLayout()).toEqual(selectThread(layout, "t2"));
    await click(saying(row(container, "t2"), "Restore"));
    expect(isMaximized(container, "t2")).toBe(false);
    expect(at).toBe(0);
  });
});

test("everything but the maximized row is inert, and all of it comes back", async () => {
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container, { beside }) => {
    const sidebar = labelled(container, "Threads");
    beside.inert = false;
    const alreadyInert = document.createElement("div");
    alreadyInert.inert = true;
    (beside.parentNode as any).appendChild(alreadyInert);
    await click(labelled(container, "Maximize Title t3"));
    expect(row(container, "t3").inert).toBeUndefined();
    expect([row(container, "t1").inert, row(container, "t2").inert, beside.inert]).toEqual([true, true, true]);
    expect(sidebar.inert).toBe(true);
    await back();
    expect([row(container, "t1").inert, row(container, "t2").inert, beside.inert, sidebar.inert]).toEqual([false, false, false, false]);
    expect(alreadyInert.inert).toBe(true);
  });
});

test("the list's scroll comes back, and '! 1 other needs you' goes back to the list at that row", async () => {
  const store = storeWith("t1", "t2", "t3");
  const ask = { executionId: "x", callId: "c", askId: "k", tool: "run_command", reason: "r", summary: "ls", asks: [] };
  await mounted(twoPanes(), store, async (container) => {
    const area = find(container, (node) => node.attributes?.class === "list-area")[0];
    area.scrollTop = 300;
    await click(labelled(container, "Maximize Title t3"));
    area.scrollTop = 0;
    let revealed = "";
    row(container, "t1").scrollIntoView = () => void (revealed = "t1");
    await act(async () => store.apply({ type: "event", event: event("t1", "perm.asked", ask) }));
    const others = find(row(container, "t3"), (node) => node.attributes?.class === "row-others")[0];
    expect(others.textContent).toBe("! 1 other needs you");
    await click(others);
    expect(isMaximized(container, "t3")).toBe(false);
    expect(area.scrollTop).toBe(300);
    expect(revealed).toBe("t1");
    expect(at).toBe(0);
  });
});

test("the maximized header has Stop while the chat replies", async () => {
  const store = storeWith("t1", "t2", "t3");
  await mounted(twoPanes(), store, async (container) => {
    await click(labelled(container, "Maximize Title t3"));
    const stop = () => find(row(container, "t3"), (node) => node.attributes?.class === "row-stop")[0];
    expect(stop()).toBeUndefined();
    await act(async () => store.apply({ type: "event", event: event("t3", "execution.started", { executionId: "x" }) }));
    await click(stop());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(posted).toContain("/api/threads/t3/stop");
  });
});

test("a reload keeps the maximized row only in the browser tab whose history marks it", async () => {
  saved.set("desk.list", JSON.stringify({ expanded: ["t3"], maximized: "t3", seen: {} }));
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    expect(isMaximized(container, "t3")).toBe(false);
  });
  entries = [{ state: null }, { state: { deskListMaximized: "t2" } }];
  at = 1;
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    expect(isMaximized(container, "t2")).toBe(true);
    expect(entries).toHaveLength(2);
  });
});
