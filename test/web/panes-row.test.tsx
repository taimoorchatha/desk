import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { attachShell } from "../../src/web/packages/panes/keys.ts";
import { EMPTY_LAYOUT, leaves, openAt, openBeside, openThread, selectThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { loadMode, saveMode, showsList } from "../../src/web/packages/panes/mode.ts";
import { createStore, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at: `${cursor}`, epoch: 0, data, cursor };
}

const saved = new Map<string, string>();
const realFetch = globalThis.fetch;
let narrow = true;
let widthListeners: (() => void)[] = [];
beforeEach(() => {
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
  saved.clear();
  narrow = true;
  widthListeners = [];
  (globalThis as any).matchMedia = (query: string) => ({
    get matches() {
      return query === "(max-width: 699px)" && narrow;
    },
    addEventListener: (_: string, on: () => void) => widthListeners.push(on),
    removeEventListener() {},
  });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
});
afterEach(() => {
  attachShell(null);
  globalThis.fetch = realFetch;
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
});

function storeWith(...threads: string[]): Store {
  const store = createStore();
  for (const thread of threads) store.apply({ type: "event", event: event(thread, "thread.created", { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "synced", cursor });
  return store;
}

// row(t1 | t2, t3), with t3 focused.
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
const savedLayout = (): Layout => JSON.parse(saved.get("desk.panes")!);
const savedList = () => JSON.parse(saved.get("desk.list")!);
const header = (root: any, key: string) => find(root, (node) => node.attributes?.["data-row"] === key)[0].childNodes[0].childNodes[0];
const rowKeys = (root: any) => find(root, (node) => node.attributes?.["data-row"] !== undefined).map((node) => node.attributes["data-row"]);
const composers = (root: any) => find(root, (node) => node.tagName === "textarea").length;
const panes = (root: any) => find(root, (node) => node.tagName === "section" && node.attributes?.["data-pane"] !== undefined).length;
const resizeTo = (isNarrow: boolean) =>
  act(async () => {
    narrow = isNarrow;
    widthListeners.forEach((on) => on());
  });

async function mounted(layout: Layout, store: Store, check: (container: any) => Promise<void>) {
  saved.set("desk.panes", JSON.stringify(layout));
  const dom = installDom();
  (document as any).querySelector = () => null;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

test("Automatic shows the list below 700 px only, Panes never, List at any width", () => {
  expect(loadMode()).toBe("automatic");
  expect([showsList("automatic", true), showsList("automatic", false)]).toEqual([true, false]);
  expect([showsList("panes", true), showsList("panes", false)]).toEqual([false, false]);
  expect([showsList("list", true), showsList("list", false)]).toEqual([true, true]);
  saved.set("desk.layout.mode", "sideways");
  expect(loadMode()).toBe("automatic");
});

test("below 700 px the open tabs are rows in reading order; Panes keeps the collapsed tabs; widening brings the panes back", async () => {
  const layout = twoPanes();
  await mounted(layout, storeWith("t1", "t2", "t3"), async (container) => {
    expect(rowKeys(container)).toEqual(["t1", "t2", "t3"]);
    expect(panes(container)).toBe(0);
    await resizeTo(false);
    expect(rowKeys(container)).toEqual([]);
    expect(panes(container)).toBe(2);
    expect(savedLayout()).toEqual(layout);
  });
  narrow = true;
  saved.set("desk.layout.mode", "panes");
  await mounted(layout, storeWith("t1", "t2", "t3"), async (container) => {
    expect(rowKeys(container)).toEqual([]);
    const focused = find(container, (node) => node.attributes?.["data-pane"] === layout.focused)[0];
    expect(find(focused, (node) => node.attributes?.role === "tab").map((tab) => tab.textContent)).toEqual(["Title t1", "Title t2", "Title t3"]);
  });
});

test("Layout: List shows the list at 1400 px, and a change of mode applies at once", async () => {
  narrow = false;
  saved.set("desk.layout.mode", "list");
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    expect(rowKeys(container)).toEqual(["t1", "t2", "t3"]);
    await act(async () => saveMode("panes"));
    expect(rowKeys(container)).toEqual([]);
    expect(panes(container)).toBe(2);
  });
});

test("tapping a folded row selects its tab as a tap on the tab does and expands it; tapping again folds it and leaves the layout", async () => {
  const layout = twoPanes();
  await mounted(layout, storeWith("t1", "t2", "t3"), async (container) => {
    // The focused tab opens expanded, and only an expanded row mounts a chat.
    expect(savedList().expanded).toEqual(["t3"]);
    expect(composers(container)).toBe(1);
    expect(header(container, "t1").attributes["aria-expanded"]).toBe("false");
    await act(async () => propsOf(header(container, "t1")).onClick());
    expect(savedLayout()).toEqual(selectThread(layout, "t1"));
    expect(header(container, "t1").attributes["aria-expanded"]).toBe("true");
    expect(savedList().expanded).toEqual(["t3", "t1"]);
    expect(composers(container)).toBe(2);
    await act(async () => propsOf(header(container, "t1")).onClick());
    expect(header(container, "t1").attributes["aria-expanded"]).toBe("false");
    expect(savedLayout()).toEqual(selectThread(layout, "t1"));
    expect(composers(container)).toBe(1);
  });
});

test("a tab that becomes focused elsewhere, such as a sidebar pick, shows expanded", async () => {
  const layout = twoPanes();
  await mounted(layout, storeWith("t1", "t2", "t3"), async (container) => {
    await act(async () => {
      location.hash = "#t-t2";
      window.dispatchEvent(new Event("hashchange"));
    });
    expect(leaves(savedLayout().root)[1]!.active).toBe(0);
    expect(header(container, "t2").attributes["aria-expanded"]).toBe("true");
  });
});
