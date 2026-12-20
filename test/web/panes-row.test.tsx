import { afterEach, beforeEach, expect, test } from "bun:test";
import { Profiler, act } from "react";
import { App } from "../../src/web/app.tsx";
import { attachShell } from "../../src/web/packages/panes/keys.ts";
import { EMPTY_LAYOUT, leaves, openAt, openBeside, openThread, selectThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { loadMode, saveMode, showsList } from "../../src/web/packages/panes/mode.ts";
import { rowSummary } from "../../src/web/packages/panes/row.tsx";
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
  // Every element sits at the top until a test places it, as the fake DOM draws nothing.
  const element = Object.getPrototypeOf(dom.container);
  element.getBoundingClientRect = () => ({ top: 0, bottom: 0 });
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    delete element.getBoundingClientRect;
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

const row = (root: any, key: string) => find(root, (node) => node.attributes?.["data-row"] === key)[0];
const glyph = (root: any, key: string) => find(row(root, key), (node) => node.attributes?.class === "row-glyph")[0].textContent;
const snippet = (root: any, key: string) => find(row(root, key), (node) => node.attributes?.class === "row-snippet")[0]?.textContent ?? "";
const apply = (store: Store, thread: string, type: string, data: unknown) => act(async () => store.apply({ type: "event", event: event(thread, type, data) }));
const ask = (askId: string) => ({ executionId: "x", callId: "c", askId, tool: "run_command", reason: "r", summary: "ls", asks: [] });
const reply = (text: string) => ({ executionId: "x", model: "m", content: [{ type: "text", text }], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });

test("a folded row mounts no chat, streaming in its thread renders nothing, and a reply that ends shows ● until it is expanded", async () => {
  const store = storeWith("t1", "t2", "t3");
  let commits = 0;
  saved.set("desk.panes", JSON.stringify(twoPanes()));
  const dom = installDom();
  (document as any).querySelector = () => null;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<Profiler id="app" onRender={() => void (commits += 1)}><App store={store} /></Profiler>));
    const container = dom.container;
    expect(composers(row(container, "t1"))).toBe(0);
    await apply(store, "t1", "execution.started", { executionId: "x" });
    expect(glyph(container, "t1")).toBe("◐");
    commits = 0;
    for (let i = 0; i < 200; i++) await act(async () => store.apply({ type: "live.text", thread: "t1", executionId: "x", delta: "word " }));
    expect(commits).toBe(0);
    expect(snippet(container, "t1")).toBe("");
    await apply(store, "t1", "msg.assistant", reply("All done here.\nMore below."));
    await apply(store, "t1", "execution.ended", { executionId: "x", outcome: "done" });
    expect(glyph(container, "t1")).toBe("●");
    expect(snippet(container, "t1")).toBe("All done here.");
    expect(find(header(container, "t1"), (node) => node.attributes?.class === "row-words")[0].textContent).toBe(", new reply");
    await act(async () => propsOf(header(container, "t1")).onClick());
    await act(async () => propsOf(header(container, "t1")).onClick());
    expect(glyph(container, "t1")).toBe("");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("a row's summary is worked out again only when its thread gains an event", () => {
  const events = [event("t1", "execution.ended", { executionId: "x", outcome: "done" })];
  const first = rowSummary(events);
  expect(rowSummary(events)).toBe(first);
  events.push(event("t1", "perm.asked", ask("k")));
  expect(rowSummary(events)).not.toBe(first);
  expect(rowSummary(events).ask).toBe("Allow run_command?");
});

test("needs you wins over replying, the ask is the snippet, and an ask expands nothing", async () => {
  const store = storeWith("t1", "t2", "t3");
  await mounted(twoPanes(), store, async (container) => {
    const before = savedList();
    await apply(store, "t1", "execution.started", { executionId: "x" });
    await apply(store, "t1", "perm.asked", ask("k"));
    expect(glyph(container, "t1")).toBe("!");
    expect(snippet(container, "t1")).toBe("Allow run_command?");
    expect(header(container, "t1").attributes["aria-expanded"]).toBe("false");
    expect(savedList().expanded).toEqual(before.expanded);
    await apply(store, "t1", "perm.answered", { askId: "k", decision: "allow" });
    expect(glyph(container, "t1")).toBe("◐");
  });
});

test("the needs-you chip counts only rows scrolled out of sight, and takes you to the first", async () => {
  const store = storeWith("t1", "t2", "t3");
  await mounted(twoPanes(), store, async (container) => {
    const area = find(container, (node) => node.attributes?.class === "list-area")[0];
    area.getBoundingClientRect = () => ({ top: 0, bottom: 500 });
    row(container, "t1").getBoundingClientRect = () => ({ top: -100, bottom: -56 });
    row(container, "t2").getBoundingClientRect = () => ({ top: 10, bottom: 54 });
    let scrolledTo = "";
    row(container, "t1").scrollIntoView = () => void (scrolledTo = "t1");
    await apply(store, "t2", "perm.asked", ask("k2"));
    expect(find(container, (node) => node.attributes?.class === "needs-chip")).toHaveLength(0);
    await apply(store, "t1", "perm.asked", ask("k1"));
    const chip = () => find(container, (node) => node.attributes?.class === "needs-chip")[0];
    expect(chip().textContent).toBe("! 1 needs you");
    // Over the list, not in it, so the chip coming or going moves no row.
    const list = find(container, (node) => node.attributes?.class === "list")[0];
    expect(find(list, (node) => node === chip())).toHaveLength(0);
    expect(chip().parentNode).toBe(area.parentNode);
    await act(async () => propsOf(chip()).onClick());
    expect(scrolledTo).toBe("t1");
    row(container, "t1").getBoundingClientRect = () => ({ top: 60, bottom: 104 });
    await act(async () => propsOf(area).onScroll());
    expect(chip()).toBeUndefined();
  });
});

test("each row carries the tab mark, its buttons are labelled, and its menu folds, expands and closes", async () => {
  const layout = twoPanes();
  await mounted(layout, storeWith("t1", "t2", "t3"), async (container) => {
    const head = row(container, "t1").childNodes[0];
    expect(head.attributes).toMatchObject({ "data-menu": "tab", "data-tab": "t1", "data-leaf": leaves(layout.root)[0]!.id });
    for (const button of find(container, (node) => node.tagName === "button" && node.attributes?.class === "row-toggle")) expect(button.textContent).not.toBe("");
    const summary = find(head, (node) => node.tagName === "summary")[0];
    expect(summary.attributes["aria-label"]).toBe("Menu for Title t1");
    const item = (words: string) => find(head, (node) => node.tagName === "button" && node.textContent === words)[0];
    await act(async () => propsOf(item("Expand")).onClick());
    expect(header(container, "t1").attributes["aria-expanded"]).toBe("true");
    await act(async () => propsOf(item("Fold")).onClick());
    expect(header(container, "t1").attributes["aria-expanded"]).toBe("false");
    await act(async () => propsOf(item("Close")).onClick());
    expect(rowKeys(container)).toEqual(["t2", "t3"]);
    expect(JSON.stringify(savedLayout())).not.toContain('"t1"');
  });
});

test("live text and new events in an expanded row scroll only its own messages, never the list", async () => {
  const store = storeWith("t1", "t2", "t3");
  await mounted(twoPanes(), store, async (container) => {
    const area = find(container, (node) => node.attributes?.class === "list-area")[0];
    // As in a browser, scrollIntoView scrolls every scrolling ancestor, the list included.
    const element = Object.getPrototypeOf(container);
    const realScroll = element.scrollIntoView;
    element.scrollIntoView = function (this: any) {
      for (let node = this.parentNode; node; node = node.parentNode) node.scrollTop = 600;
    };
    try {
      area.scrollTop = 0;
      await apply(store, "t3", "execution.started", { executionId: "x" });
      for (let i = 0; i < 5; i++) await act(async () => store.apply({ type: "live.text", thread: "t3", executionId: "x", delta: "word " }));
      await apply(store, "t3", "msg.assistant", reply("done"));
      expect(area.scrollTop).toBe(0);
    } finally {
      element.scrollIntoView = realScroll;
    }
  });
});

test("an expanded row is the box its chat's floating parts sit in, as a pane is", async () => {
  const css = await Bun.file(new URL("../../src/web/packages/panes/list.css", import.meta.url)).text();
  const rowBox = css.match(/\.row-box \{([^}]*)\}/)![1]!;
  expect(rowBox).toContain("position: relative");
  expect(rowBox).toContain("overflow: clip");
});

test("an ask from a chat started under a row's chat makes that row need you, folded, and counts in the chip", async () => {
  const store = storeWith("t1", "t2");
  const parent = { thread: "t1", by: "model", call: "c1", execution: "x1", depth: 1 };
  store.apply({ type: "event", event: event("k1", "thread.created", { title: "Child", model: "m", effort: "medium", system: "s", parent }) });
  store.apply({ type: "event", event: event("k2", "thread.created", { title: "Grandchild", model: "m", effort: "medium", system: "s", parent: { ...parent, thread: "k1", depth: 2 } }) });
  await mounted(openThread(openThread(EMPTY_LAYOUT, "t1"), "t2"), store, async (container) => {
    await apply(store, "t1", "execution.started", { executionId: "x1" });
    expect(glyph(container, "t1")).toBe("◐");
    await apply(store, "k2", "perm.asked", ask("deep"));
    expect(glyph(container, "t1")).toBe("!");
    expect(snippet(container, "t1")).toBe("Grandchild asks: Allow run_command?");
    expect(header(container, "t1").attributes["aria-expanded"]).toBe("false");

    const area = find(container, (node) => node.attributes?.class === "list-area")[0];
    area.getBoundingClientRect = () => ({ top: 0, bottom: 500 });
    row(container, "t1").getBoundingClientRect = () => ({ top: -100, bottom: -56 });
    await act(async () => propsOf(area).onScroll());
    expect(find(container, (node) => node.attributes?.class === "needs-chip")[0].textContent).toBe("! 1 needs you");

    await apply(store, "k2", "perm.answered", { askId: "deep", decision: "allow" });
    expect(glyph(container, "t1")).toBe("◐");
    expect(find(container, (node) => node.attributes?.class === "needs-chip")).toHaveLength(0);
  });
});

test("expanding a fourth row folds the one expanded longest ago, and its chat unmounts", async () => {
  const layout = openThread(twoPanes(), "t4");
  await mounted(layout, storeWith("t1", "t2", "t3", "t4"), async (container) => {
    expect(savedList().expanded).toEqual(["t4"]);
    for (const key of ["t1", "t2", "t3"]) await act(async () => propsOf(header(container, key)).onClick());
    expect(savedList().expanded).toEqual(["t1", "t2", "t3"]);
    expect(header(container, "t4").attributes["aria-expanded"]).toBe("false");
    expect(composers(container)).toBe(3);
    expect(composers(row(container, "t4"))).toBe(0);
  });
});

test("a row the owner expands is brought into view once its box has drawn, even when it was already the focused tab", async () => {
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    const revealed: string[] = [];
    for (const key of ["t1", "t3"]) row(container, key).scrollIntoView = () => void revealed.push(`${key}:${composers(row(container, key))}`);
    await act(async () => propsOf(header(container, "t3")).onClick());
    expect(revealed).toEqual([]);
    await act(async () => propsOf(header(container, "t3")).onClick());
    expect(revealed).toEqual(["t3:1"]);
    revealed.length = 0;
    await act(async () => propsOf(header(container, "t1")).onClick());
    expect(revealed.at(-1)).toBe("t1:1");
  });
});

test("an expanded row opens at its newest message, scrolling only its own message box", async () => {
  const store = storeWith("t1", "t2", "t3");
  for (let i = 0; i < 5; i++) store.apply({ type: "event", event: event("t1", "msg.assistant", reply(`reply ${i}`)) });
  await mounted(twoPanes(), store, async (container) => {
    const element = Object.getPrototypeOf(container);
    Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => 900 });
    try {
      const area = find(container, (node) => node.attributes?.class === "list-area")[0];
      area.scrollTop = 0;
      await act(async () => propsOf(header(container, "t1")).onClick());
      const messages = find(row(container, "t1"), (node) => node.attributes?.class === "messages")[0];
      expect(messages.scrollTop).toBe(900);
      expect(area.scrollTop).toBe(0);
    } finally {
      delete element.scrollHeight;
    }
  });
});

test("a flick at the end of a row's messages or terminal stops there instead of scrolling the list", async () => {
  const css = await Bun.file(new URL("../../src/web/packages/panes/list.css", import.meta.url)).text();
  const rule = css.match(/([^}\n]*)\{\s*overscroll-behavior: contain;\s*\}/)!;
  expect(rule[1]).toContain(".row-box .messages");
  expect(rule[1]).toContain(".row-box .xterm-viewport");
});
