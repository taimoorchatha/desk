// The Pinned section of the thread list (#108): where it sits, what its rows
// keep, how it folds, and how a chat is pinned, moved and unpinned.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { buildMenu, type ItemRow, type Row } from "../../src/web/packages/context/build.ts";
import { menuItems } from "../../src/web/packages/threads/menu.ts";
import { orderAfterMove, orderAt, pinnedChats } from "../../src/web/packages/threads/pinned.ts";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { THREAD_DRAG_TYPE } from "../../src/web/drag.ts";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { needsYou } from "../../src/web/packages/needs-you/index.ts";
import { register, registeredIds, unregister } from "../../src/web/slots.tsx";
import { topRowOf } from "../../src/web/packages/children/tree.ts";
import { childOf, created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

// The gold mark is the needs-you package's thread.mark. Only a missing
// registration is added, and taken away again at the end, so later files
// find the registry as it was.
const isOurs = !registeredIds().includes(needsYou.id);
if (isOurs) register(needsYou);
afterAll(() => {
  if (isOurs) unregister(needsYou.id);
});

const realFetch = globalThis.fetch;
let posted: { path: string; body: any }[];
let saved: Map<string, string>;
let dom: ReturnType<typeof installDom>;
let root: any;
let store: Store;

const pinned = (thread: string, order: number) => event(thread, "thread.pinned", { pinned: true, order });
const apply = (...events: ReturnType<typeof event>[]) => act(async () => events.forEach((each) => store.apply({ type: "event", event: each })));
const mount = () => act(async () => root.render(<Sidebar store={store} active={null} defaultWorkspace="/home/me" version="" />));

beforeEach(async () => {
  posted = [];
  saved = new Map();
  (globalThis as any).location = { hash: "" };
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) posted.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true });
  }) as any;
  store = createStore();
  // Activity order, newest last: a, b, c, d. The list shows newest first.
  for (const [id, title] of [["a", "Alpha"], ["b", "Bravo"], ["c", "Charlie"], ["d", "Delta"]]) store.apply({ type: "event", event: created(id!, title!) });
  store.apply({ type: "synced", cursor: store.get().cursor });
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.uninstall();
  globalThis.fetch = realFetch;
  for (const name of ["localStorage", "location"]) delete (globalThis as any)[name];
});

const link = (thread: string) => find(dom.container, (node) => node.tagName === "a" && node.attributes.href === `#t-${thread}`);
const section = () => find(dom.container, (node) => node.tagName === "details" && node.attributes.class === "pinned");
const idsIn = (at: any) => findAll(at, (node) => node.tagName === "li" && node.attributes["data-thread"] !== undefined).map((node) => node.attributes["data-thread"]);
const mainList = () => find(dom.container, (node) => node.tagName === "ul" && node.parentNode.attributes?.class === "drawer");

test("pinned chats sit at the top in the order pinned, whatever their activity; the rest keeps its order", async () => {
  await apply(pinned("b", 1), pinned("a", 2), event("a", "msg.user", { text: "hi", clientId: "x" }));
  await mount();
  expect(section().textContent).toContain("Pinned (2)");
  expect(idsIn(section())).toEqual(["b", "a"]);
  // d and c are unpinned, newest first; a pinned chat is not listed twice.
  expect(idsIn(mainList())).toEqual(["d", "c"]);
});

test("there is no Pinned section until a chat is pinned, and unpinning the last one removes it", async () => {
  await mount();
  expect(section()).toBeUndefined();
  await apply(pinned("a", 1));
  expect(section()).toBeDefined();
  await apply(event("a", "thread.pinned", { pinned: false }));
  expect(section()).toBeUndefined();
  expect(idsIn(mainList())).toEqual(["d", "c", "b", "a"]);
});

test("a pinned chat keeps its running dot, its ! and its folded chats line, which unfolds in place", async () => {
  await apply(created("k", "Kid", childOf("a")), event("k", "perm.asked", { askId: "q1" }), event("a", "execution.started", { executionId: "x1" }), pinned("a", 1));
  await mount();
  const row = link("a").parentNode;
  expect(row.textContent).toContain("replying");
  expect(row.textContent).toContain("!");
  const line = find(section(), (node) => node.attributes?.class === "child-line");
  expect(line.textContent).toContain("1 chat");
  expect(link("k")).toBeUndefined();

  await act(async () => reactProps(find(line, (node) => node.tagName === "button")).onClick());
  expect(idsIn(section())).toEqual(["a", "k"]);
  expect(idsIn(mainList())).not.toContain("k");
});

test("a pinned chat that sat under another leaves that chat's family and shows in Pinned", async () => {
  await apply(created("k", "Kid", childOf("a")), pinned("k", 1));
  await mount();
  expect(idsIn(section())).toEqual(["k"]);
  expect(find(dom.container, (node) => node.attributes?.class === "child-line")).toBeUndefined();
});

test("an archived chat is not in Pinned, even if a stale pin is left", async () => {
  await apply(pinned("a", 1), event("a", "thread.archived", { archived: true }));
  await mount();
  expect(section()).toBeUndefined();
});

test("the fold is remembered in this browser", async () => {
  await apply(pinned("a", 1));
  await mount();
  expect(reactProps(section()).open).toBe(true);
  await act(async () => reactProps(section()).onToggle({ currentTarget: { open: false } }));
  expect(reactProps(section()).open).toBe(false);
  expect(saved.get("desk.pinnedFolded")).toBe("1");

  // A reload: a fresh sidebar reads it back.
  await act(async () => root.unmount());
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await mount();
  expect(reactProps(section()).open).toBe(false);
  await act(async () => reactProps(section()).onToggle({ currentTarget: { open: true } }));
  expect(saved.get("desk.pinnedFolded")).toBe("0");
});

test("a row's ⋯ menu pins, moves and unpins", async () => {
  await apply(pinned("a", 1), pinned("b", 2));
  await mount();
  const menuOf = async (thread: string) => {
    await act(async () => reactProps(find(link(thread).parentNode, (node) => node.attributes?.["aria-label"] === "Thread actions")).onClick());
    return findAll(link(thread).parentNode, (node) => node.attributes?.role === "menuitem").map((node) => node.textContent);
  };
  const choose = (thread: string, text: string) => act(async () => reactProps(find(link(thread).parentNode, (node) => node.attributes?.role === "menuitem" && node.textContent === text)).onClick());

  expect(await menuOf("c")).toContain("Pin");
  await choose("c", "Pin");
  expect(posted.pop()).toEqual({ path: "/api/threads/c/pin", body: { pinned: true } });

  // a is first of two: it can only move down, and moving is a reorder past b.
  const first = await menuOf("a");
  expect(first).toContain("Unpin");
  expect(first).toContain("Move down in Pinned");
  expect(first).not.toContain("Move up in Pinned");
  await choose("a", "Move down in Pinned");
  expect(posted.pop()).toEqual({ path: "/api/threads/a/pin", body: { pinned: true, order: 3 } });

  await act(async () => reactProps(find(link("a").parentNode, (node) => node.attributes?.["aria-label"] === "Thread actions")).onClick());
  await choose("a", "Unpin");
  expect(posted.pop()).toEqual({ path: "/api/threads/a/pin", body: { pinned: false } });
});

test("dropping a pinned row on another's puts it in that place; anything else does nothing", async () => {
  await apply(pinned("a", 1), pinned("b", 2), pinned("c", 3));
  await mount();
  const list = find(section(), (node) => node.tagName === "ul");
  const drop = (dragged: string, over: string, types = [THREAD_DRAG_TYPE]) => {
    let prevented = false;
    const e = {
      dataTransfer: { types, getData: () => dragged },
      target: { closest: () => ({ getAttribute: () => over }) },
      preventDefault: () => (prevented = true),
    };
    return act(async () => void reactProps(list).onDrop(e)).then(() => prevented);
  };
  await drop("a", "c");
  expect(posted.pop()).toEqual({ path: "/api/threads/a/pin", body: { pinned: true, order: 4 } });
  await drop("c", "a");
  expect(posted.pop()).toEqual({ path: "/api/threads/c/pin", body: { pinned: true, order: 0 } });
  await drop("c", "b");
  expect(posted.pop()).toEqual({ path: "/api/threads/c/pin", body: { pinned: true, order: 1.5 } });

  await drop("a", "a");
  await drop("d", "a");
  expect(posted).toEqual([]);
});

test("the right-click menu offers Pin, Unpin and moving, each posting to the pin route", async () => {
  await apply(pinned("a", 1), pinned("b", 2));
  const element = dom.container as unknown as Element;
  const rows = (thread: string): ItemRow[] => {
    const built: Row[] = buildMenu({ target: { kind: "chat", thread }, element }, { store, thread }, { items: menuItems, commands: new Set(), bindings: [] });
    return built.filter((row): row is ItemRow => row.kind === "item");
  };
  const run = (thread: string, id: string) => act(async () => void (await rows(thread).find((row) => row.item.id === id)!.item.run!(rows(thread)[0]!.ctx, "")));

  expect(rows("c").map((row) => row.title)).toContain("Pin");
  expect(rows("a").map((row) => row.title)).toEqual(expect.arrayContaining(["Unpin", "Move down in Pinned"]));
  expect(rows("a").map((row) => row.title)).not.toContain("Move up in Pinned");
  expect(rows("b").map((row) => row.title)).not.toContain("Move down in Pinned");

  await run("c", "threads.pin");
  await run("b", "threads.move-up");
  await run("a", "threads.pin");
  expect(posted).toEqual([
    { path: "/api/threads/c/pin", body: { pinned: true } },
    { path: "/api/threads/b/pin", body: { pinned: true, order: 0 } },
    { path: "/api/threads/a/pin", body: { pinned: false } },
  ]);

  await apply(event("c", "thread.archived", { archived: true }));
  expect(rows("c").map((row) => row.title)).not.toContain("Pin");
});

test("orderAt places a chat between its new neighbours, or past either end", () => {
  const at = (id: string, pinOrder: number) => ({ id, pinOrder, title: id, model: "m", updatedAt: id, running: false });
  const list = [at("a", 1), at("b", 2), at("c", 3)];
  expect(orderAt(list, "c", 0)).toBe(0);
  expect(orderAt(list, "a", 1)).toBe(2.5);
  expect(orderAt(list, "a", 2)).toBe(3 + 1);
  expect(orderAt([at("a", 1)], "a", 0)).toBe(1);
  expect(orderAfterMove(list, "a", -1)).toBeUndefined();
  expect(orderAfterMove(list, "c", 1)).toBeUndefined();
  expect(orderAfterMove(list, "c", -1)).toBe(1.5);
  // Two browsers pinned at once with the same order: a stable order by id.
  expect(pinnedChats([at("z", 1), at("y", 1)]).map((thread) => thread.id)).toEqual(["y", "z"]);
});

test("a notice from under a pinned chat lands on the pinned chat's row, not its parent's", async () => {
  await apply(created("k", "Kid", childOf("a")), created("g", "Grandkid", childOf("k")));
  expect(topRowOf(store.get().threads.get("g")!, store.get().threads).id).toBe("a");
  await apply(pinned("k", 1));
  expect(topRowOf(store.get().threads.get("g")!, store.get().threads).id).toBe("k");
});

// Rows re-render on every stored event of their chat, so a closed menu must not
// scan every thread for the places Move up and Move down would take.
test("a pinned row works out its Move targets only while its menu is open", async () => {
  await apply(pinned("a", 1), pinned("b", 2));
  await mount();
  const threadScans = { count: 0 };
  const realValues = Map.prototype.values;
  Map.prototype.values = function (this: Map<unknown, unknown>) {
    if (this === store.get().threads) threadScans.count++;
    return realValues.call(this);
  } as typeof Map.prototype.values;
  try {
    // What an event costs a chat that is not pinned is the most it may cost one that is.
    await apply(event("c", "msg.user", { text: "hi", clientId: "x" }));
    const scansBesideUnpinned = threadScans.count;
    threadScans.count = 0;
    await apply(event("a", "msg.user", { text: "hi", clientId: "x" }));
    expect(threadScans.count).toBe(scansBesideUnpinned);
    threadScans.count = 0;
    await act(async () => reactProps(find(link("a").parentNode, (node) => node.attributes?.["aria-label"] === "Thread actions")).onClick());
    expect(threadScans.count).toBeGreaterThan(0);
  } finally {
    Map.prototype.values = realValues;
  }
});

test("a pinned chat that sat under another keeps its needs-you mark in Pinned", async () => {
  await apply(created("k", "Kid", childOf("a")), event("k", "perm.asked", { askId: "q1", tool: "run_command" }), pinned("k", 1));
  const sidebar = <Sidebar store={store} active={null} defaultWorkspace="/home/me" version="" />;
  await act(async () => root.render(<StoreContext.Provider value={store}>{sidebar}</StoreContext.Provider>));
  const rowOfK = find(section(), (node) => node.tagName === "li" && node.attributes["data-thread"] === "k");
  expect(rowOfK.textContent).toContain("Needs you: Allow run_command?");
});

test("opening a pinned chat that sat under another leaves that other chat's family folded", async () => {
  await apply(created("k", "Kid", childOf("a")), created("j", "Jay", childOf("a")), pinned("k", 1));
  await act(async () => root.render(<Sidebar store={store} active="k" defaultWorkspace="/home/me" version="" />));
  expect(idsIn(mainList())).not.toContain("j");
});

test("opening a chat under a pinned chat unfolds only the families that hold it", async () => {
  await apply(created("k", "Kid", childOf("a")), created("g", "Grandkid", childOf("k")), created("h", "Other grandkid", childOf("k")), pinned("k", 1));
  await act(async () => root.render(<Sidebar store={store} active="g" defaultWorkspace="/home/me" version="" />));
  expect(idsIn(section())).toContain("h");
  expect(idsIn(mainList())).toEqual(["d", "c", "b", "a"]);
});
