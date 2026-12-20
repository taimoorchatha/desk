import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { onKeyDown } from "../../src/web/keys.ts";
import { attachShell } from "../../src/web/packages/panes/keys.ts";
import { EMPTY_LAYOUT, itemKey, leaves, minimizePane, openBeside, openThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { barState } from "../../src/web/packages/panes/minimized.tsx";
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
let narrow = false;
beforeEach(() => {
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
  saved.clear();
  narrow = false;
  (globalThis as any).matchMedia = () => ({ matches: narrow, addEventListener() {}, removeEventListener() {} });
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
  return store;
}

// t1, t2 and t3 side by side, with t3 focused.
const threePanes = () => openBeside(openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2"), "t3");
const leafOf = (layout: Layout, thread: string) => leaves(layout.root).find((leaf) => itemKey(leaf.tabs[0]!) === thread)!.id;
const savedLayout = (): Layout => JSON.parse(saved.get("desk.panes")!);
const minimized = (layout: Layout) => leaves(layout.root).filter((leaf) => leaf.minimized).map((leaf) => itemKey(leaf.tabs[0]!));

test("a minimized pane draws as an upright bar with its chat's title, and open panes offer to minimize", () => {
  const layout = threePanes();
  saved.set("desk.panes", JSON.stringify(minimizePane(layout, leafOf(layout, "t1"))));
  const html = renderToStaticMarkup(<App store={storeWith("t1", "t2", "t3")} />);
  expect(html).toContain('class="pane minimized"');
  expect(html).toContain("width:calc(0% + 28px)");
  expect(html).toMatch(/<button class="pane-bar vertical idle" aria-label="Restore Title t1"[^>]*><span class="pane-bar-title">Title t1</);
  expect(html.match(/aria-label="Minimize pane"/g)?.length).toBe(2);
});

test("with one pane open there is nothing to minimize", () => {
  const layout = threePanes();
  saved.set("desk.panes", JSON.stringify(minimizePane(minimizePane(layout, leafOf(layout, "t1")), leafOf(layout, "t2"))));
  expect(renderToStaticMarkup(<App store={storeWith("t1", "t2", "t3")} />)).not.toContain("Minimize pane");
});

test("the bar's glyph says the chat needs you over replying over done", () => {
  const store = storeWith("a", "b");
  expect(barState(store.get(), ["a"])).toBe("idle");
  store.apply({ type: "event", event: event("a", "execution.ended", { executionId: "x", outcome: "done" }) });
  expect(barState(store.get(), ["a"])).toBe("done");
  store.apply({ type: "event", event: event("b", "execution.started", { executionId: "y" }) });
  expect(barState(store.get(), ["a", "b"])).toBe("running");
  const ask = { executionId: "y", callId: "c", askId: "k", tool: "run_command", reason: "r", summary: "ls", asks: [] };
  store.apply({ type: "event", event: event("b", "perm.asked", ask) });
  expect(barState(store.get(), ["a", "b"])).toBe("needs");
  store.apply({ type: "event", event: event("b", "perm.answered", { askId: "k", decision: "allow" }) });
  expect(barState(store.get(), ["b"])).toBe("running");
  store.apply({ type: "event", event: event("a", "execution.ended", { executionId: "z", outcome: "failed" }) });
  expect(barState(store.get(), ["a"])).toBe("needs");
});

function find(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (match(node)) found.push(node);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}
const clickOn = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!].onClick();

async function mounted(layout: Layout, check: (container: any) => Promise<void>) {
  saved.set("desk.panes", JSON.stringify(layout));
  const dom = installDom();
  (document as any).querySelector = () => null;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={storeWith("t1", "t2", "t3")} />));
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}
const labelled = (root: any, label: string) => find(root, (node) => node.attributes?.["aria-label"] === label);

test("the header's button minimizes a pane, and clicking its bar restores it", async () => {
  await mounted(threePanes(), async (container) => {
    await act(async () => clickOn(labelled(container, "Minimize pane")[0]));
    expect(minimized(savedLayout())).toEqual(["t1"]);
    await act(async () => clickOn(labelled(container, "Restore Title t1")[0]));
    expect(minimized(savedLayout())).toEqual([]);
    expect(savedLayout().focused).toBe(leafOf(savedLayout(), "t1"));
  });
});

test("below 700 px, where the panes collapse into tabs, there is no bar and no minimize button", async () => {
  narrow = true;
  const layout = threePanes();
  await mounted(minimizePane(layout, leafOf(layout, "t1")), async (container) => {
    expect(labelled(container, "Minimize pane")).toHaveLength(0);
    expect(find(container, (node) => node.attributes?.class?.startsWith("pane-bar"))).toHaveLength(0);
  });
});

function press(code: string, mods: { ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean }) {
  const e = { code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods, target: null, isComposing: false, defaultPrevented: false };
  onKeyDown(Object.assign(e, { preventDefault: () => void (e.defaultPrevented = true) }) as any, createStore(), true);
}

test("Ctrl+M minimizes the focused pane, Alt+Shift+M restores them all, and below 700 px Ctrl+M does nothing", async () => {
  await import("../../src/web/packages/index.ts");
  let current = threePanes();
  let isNarrow = false;
  attachShell({ layout: () => current, change: (next) => void (current = next), close() {}, narrow: () => isNarrow });
  press("KeyM", { ctrlKey: true });
  expect(minimized(current)).toEqual(["t3"]);
  press("KeyM", { ctrlKey: true });
  expect(minimized(current)).toEqual(["t2", "t3"]);
  press("KeyM", { ctrlKey: true });
  expect(minimized(current)).toEqual(["t2", "t3"]);
  press("KeyM", { altKey: true, shiftKey: true });
  expect(minimized(current)).toEqual([]);
  isNarrow = true;
  press("KeyM", { ctrlKey: true });
  expect(minimized(current)).toEqual([]);
});
