// The pane shell's side of desk's right-click menu: what it marks, the tab a
// right-click selects, and Close tab on a running terminal asking as its × does.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { buildMenu, type ItemRow } from "../../src/web/packages/context/build.ts";
import { registryNow } from "../../src/web/packages/context/menu.tsx";
import { commandById } from "../../src/web/keys.ts";
import { attachedShell } from "../../src/web/packages/panes/keys.ts";
import { activeKey, EMPTY_LAYOUT, itemKey, leaves, openBeside, openTerminal, openThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { terminalCloser } from "../../src/web/packages/terminal/close.ts";
import { refreshTerminals } from "../../src/web/packages/terminal/status.tsx";
import { packageDefinition, putBack, register, registeredIds, unregister, type DeskPackage } from "../../src/web/slots.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { created } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

// The terminal package's panel is a stand-in, but its closer is the real one.
const standIn = { id: "fake-terminal", slots: { panel: { kind: "terminal", render: () => <p>shell</p> }, "panes.tab-close": terminalCloser } };
let realTerminal: DeskPackage | undefined;
beforeAll(() => {
  if (registeredIds().includes("terminal")) realTerminal = packageDefinition("terminal");
  unregister("terminal");
  register(standIn);
});
afterAll(() => {
  unregister("fake-terminal");
  if (realTerminal) putBack(realTerminal);
});

const saved = new Map<string, string>();
const realFetch = globalThis.fetch;
const deleted: string[] = [];
beforeEach(async () => {
  saved.clear();
  deleted.length = 0;
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  (globalThis as any).history = { replaceState() {} };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") deleted.push(url);
    if (url === "/api/terminals" && !init?.method) return Response.json([{ id: "x1", folder: "/work/desk", title: "", state: "running" }]);
    if (url === "/api/threads" && init?.method === "POST") return Response.json({ id: "n1" });
    return new Response("{}", { status: url === "/api/status" ? 500 : 200 });
  }) as typeof fetch;
  await refreshTerminals();
});
afterEach(() => {
  for (const name of ["location", "history", "localStorage", "matchMedia"]) delete (globalThis as any)[name];
  globalThis.fetch = realFetch;
});

function storeWith(...threads: string[]): Store {
  const store = createStore();
  for (const thread of threads) store.apply({ type: "event", event: created(thread, `Title ${thread}`) });
  return store;
}

function findAll(node: any, match: (node: any) => boolean, found: any[] = []): any[] {
  if (match(node)) found.push(node);
  for (const child of node.childNodes ?? []) findAll(child, match, found);
  return found;
}
const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
const marked = (page: any, kind: string) => findAll(page, (node) => node.attributes?.["data-menu"] === kind);

async function mounted(layout: Layout | null, store: Store, check: (page: any) => Promise<void>) {
  if (layout) saved.set("desk.panes", JSON.stringify(layout));
  const dom = installDom();
  (document as any).querySelector = () => null;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  try {
    await act(async () => root.render(<App store={store} />));
    await check(dom.container);
  } finally {
    await act(async () => root.unmount());
    await new Promise((resolve) => setTimeout(resolve, 0));
    dom.uninstall();
  }
}

test("every tab is marked with its key and pane, and every pane with its id", async () => {
  const layout = openThread(openThread(EMPTY_LAYOUT, "a"), "b");
  const leaf = layout.root!.id;
  await mounted(layout, storeWith("a", "b"), async (page) => {
    const tabs = marked(page, "tab").map((node) => [node.attributes["data-tab"], node.attributes["data-leaf"]]);
    expect(tabs).toEqual([
      ["a", leaf],
      ["b", leaf],
    ]);
    const panes = marked(page, "pane").map((node) => [node.tagName.toLowerCase(), node.attributes["data-leaf"]]);
    expect(panes).toEqual([["section", leaf]]);
  });
});

test("with nothing open, the main area is a pane with no id", async () => {
  await mounted(null, storeWith("a"), async (page) => {
    const panes = marked(page, "pane").map((node) => [node.tagName.toLowerCase(), node.attributes["data-leaf"]]);
    expect(panes).toEqual([["main", ""]]);
  });
});

test("a right-click selects its tab before the menu reads the layout, so the keys shown act on it", async () => {
  await mounted(openThread(openThread(EMPTY_LAYOUT, "a"), "b"), storeWith("a", "b"), async (page) => {
    const tabA = marked(page, "tab")[0];
    expect(activeKey(attachedShell()!.layout())).toBe("b");
    // Outside act: the menu is built in this same event, before React renders.
    propsOf(tabA).onContextMenu({});
    expect(activeKey(attachedShell()!.layout())).toBe("a");
    await act(async () => {});
    expect(leaves(JSON.parse(saved.get("desk.panes")!).root)[0]!.active).toBe(0);
  });
});

test("Close tab on a running terminal's tab asks as its × does, and ends nothing until Yes", async () => {
  const layout = openTerminal(openThread(EMPTY_LAYOUT, "a"), "x1", "/work/desk");
  await mounted(layout, storeWith("a"), async (page) => {
    const tab = marked(page, "tab").find((node) => node.attributes["data-tab"] === "terminal:x1");
    const target = { kind: "tab" as const, key: tab.attributes["data-tab"], leaf: tab.attributes["data-leaf"] };
    const rows = buildMenu({ target, element: tab }, { store: storeWith("a"), thread: "a" }, registryNow());
    const close = rows.find((row): row is ItemRow => row.kind === "item" && row.title === "Close tab")!;
    await act(async () => void (await commandById(close.item.command!)!.run({ store: close.ctx.store, thread: close.ctx.thread }, "")));
    expect(findAll(page, (node) => node.attributes?.["aria-label"] === "End terminal desk?").length).toBe(1);
    expect(deleted).toEqual([]);
    expect(leaves(attachedShell()!.layout().root).flatMap((leaf) => leaf.tabs.map(itemKey))).toContain("terminal:x1");
  });
});

test("narrow with Layout: Panes, each tab in the one strip is marked with its own pane, so New chat lands beside it", async () => {
  (globalThis as any).matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  saved.set("desk.layout.mode", "panes");
  const split = openBeside(openThread(EMPTY_LAYOUT, "a"), "b");
  const [leafA, leafB] = leaves(split.root).map((leaf) => leaf.id);
  const store = storeWith("a", "b");
  await mounted({ ...split, focused: leafA! }, store, async (page) => {
    // The focused pane's strip holds every tab; the other pane stays mounted, hidden.
    const strip = findAll(page, (node) => node.attributes?.["data-pane"] === leafA)[0];
    const tabs = marked(strip, "tab").map((node) => [node.attributes["data-tab"], node.attributes["data-leaf"]]);
    expect(tabs).toEqual([
      ["a", leafA],
      ["b", leafB],
    ]);
    const tabB = marked(strip, "tab").find((node) => node.attributes["data-tab"] === "b");
    propsOf(tabB).onContextMenu({});
    const target = { kind: "tab" as const, key: "b", leaf: tabB.attributes["data-leaf"] };
    const rows = buildMenu({ target, element: tabB }, { store, thread: "b" }, registryNow(), true);
    const newChat = rows.find((row): row is ItemRow => row.kind === "item" && row.title === "New chat")!;
    const asTab = newChat.children.find((row): row is ItemRow => row.kind === "item" && row.title === "As a tab")!;
    await act(async () => void (await asTab.item.run!(asTab.ctx, "")));
    const holder = leaves(attachedShell()!.layout().root).find((leaf) => leaf.tabs.some((tab) => itemKey(tab) === "n1"));
    expect(holder?.id).toBe(leafB);
  });
});

// A phone's list: no tab strip, so the row itself asks before a running shell ends.
test("in the list, Close tab and the row's ⋯ Close on a running terminal ask on its row, and Yes ends it", async () => {
  (globalThis as any).matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  const store = storeWith("a");
  await mounted(openTerminal(openThread(EMPTY_LAYOUT, "a"), "x1", "/work/desk"), store, async (page) => {
    const row = () => findAll(page, (node) => node.attributes?.["data-row"] === "terminal:x1")[0];
    const asks = () => findAll(row(), (node) => node.attributes?.["aria-label"] === "End terminal desk?");
    const open = () => leaves(attachedShell()!.layout().root).flatMap((leaf) => leaf.tabs.map(itemKey));
    const head = marked(row(), "tab")[0];
    const target = { kind: "tab" as const, key: "terminal:x1", leaf: head.attributes["data-leaf"] };
    const rows = buildMenu({ target, element: head }, { store, thread: "a" }, registryNow(), true);
    const close = rows.find((each): each is ItemRow => each.kind === "item" && each.title === "Close tab")!;
    await act(async () => void (await (close.item.run ?? commandById(close.item.command!)!.run)(close.ctx, "")));
    expect(asks().length).toBe(1);
    expect(deleted).toEqual([]);
    expect(open()).toContain("terminal:x1");

    const no = findAll(asks()[0], (node) => node.tagName?.toLowerCase() === "button" && node.textContent === "No")[0];
    await act(async () => propsOf(no).onClick());
    expect(asks().length).toBe(0);
    const menuClose = findAll(row(), (node) => node.tagName?.toLowerCase() === "button" && node.textContent === "Close")[0];
    await act(async () => propsOf(menuClose).onClick());
    expect(asks().length).toBe(1);
    expect(open()).toContain("terminal:x1");

    const yes = findAll(asks()[0], (node) => node.tagName?.toLowerCase() === "button" && node.textContent === "Yes")[0];
    await act(async () => propsOf(yes).onClick());
    expect(open()).not.toContain("terminal:x1");
    expect(deleted.length).toBe(1);
  });
});
