// The threads package's items in desk's right-click menu: a chat's row and a
// chat's tab. Each posts to the route its ⋯ button posts to, and the two that
// open something on screen (Redact title…, Under this chat) go through the
// mounted row and sidebar.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { buildMenu, type ItemRow, type Row } from "../../src/web/packages/context/build.ts";
import type { MenuItem, MenuTarget, Picked } from "../../src/web/packages/context/item.ts";
import { menuItems } from "../../src/web/packages/threads/menu.ts";
import { setSidebarHidden } from "../../src/web/packages/threads/sidebar-hide.tsx";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { childOf, created, event, find, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

// Panes' New chat submenu, which Under this chat sits in, is panes' own item.
const panesNewChat: MenuItem = { on: "chat", id: "panes.new-chat", title: "New chat", group: "new", submenu: true };
const panesNewChatOnTab: MenuItem = { ...panesNewChat, on: "tab", id: "panes.new-chat-tab" };

const realFetch = globalThis.fetch;
let posted: { path: string; body: any }[];
let dom: ReturnType<typeof installDom>;
let root: any;
let store: Store;

beforeEach(async () => {
  posted = [];
  (globalThis as any).location = { hash: "" };
  (globalThis as any).localStorage = { getItem: () => null, setItem: () => {} };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) {
      posted.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json({ id: "t9" });
    }
    if (path === "/api/settings") return Response.json({ effective: { defaults: { model: "m", effort: "high", workspace: "/w" } }, file: {}, problem: null, versions: [] });
    return Response.json([]);
  }) as any;
  store = createStore();
  store.apply({ type: "event", event: created("a", "Plan the trip") });
  store.apply({ type: "synced", cursor: store.get().cursor });
  dom = installDom();
  Object.getPrototypeOf(dom.container).getBoundingClientRect = () => ({ bottom: 40 });
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await mountSidebar();
});

afterEach(async () => {
  await act(async () => root.unmount());
  delete Object.getPrototypeOf(dom.container).getBoundingClientRect;
  dom.uninstall();
  globalThis.fetch = realFetch;
  for (const name of ["localStorage", "location"]) delete (globalThis as any)[name];
});

const mountSidebar = () => act(async () => root.render(<Sidebar store={store} active={null} defaultWorkspace="/home/me" version="" />));
const apply = (e: ReturnType<typeof event>) => act(async () => store.apply({ type: "event", event: e }));

// The menu's rows for a target, as the context package builds them.
function rowsFor(target: MenuTarget, withPanes = true): Row[] {
  const element = dom.container as unknown as Element;
  const picked: Picked = { target, element };
  const items = withPanes ? [...menuItems, panesNewChat, panesNewChatOnTab] : menuItems;
  return buildMenu(picked, { store, thread: "a" }, { items, commands: new Set(), bindings: [] });
}
const chat = (thread: string): MenuTarget => ({ kind: "chat", thread });
const tab = (key: string): MenuTarget => ({ kind: "tab", key, leaf: "l1" });
const itemRows = (rows: Row[]): ItemRow[] => rows.filter((row): row is ItemRow => row.kind === "item").flatMap((row) => [row, ...itemRows(row.children)]);
const titles = (rows: Row[]) => itemRows(rows).map((row) => row.title);
const rowOf = (rows: Row[], id: string) => itemRows(rows).find((row) => row.item.id === id)!;
const run = (row: ItemRow, args = "") => act(async () => void (await row.item.run!(row.ctx, args)));
const link = (thread: string) => find(dom.container, (node) => node.tagName === "a" && node.attributes.href === `#t-${thread}`);
const button = (text: string) => find(dom.container, (node) => node.tagName === "button" && node.textContent === text);

test("a sidebar row is marked as a chat with its thread", () => {
  const row = link("a").parentNode;
  expect(row.attributes["data-menu"]).toBe("chat");
  expect(row.attributes["data-thread"]).toBe("a");
});

test("a chat's menu offers Under this chat, Rename and Archive; Redact title only after a rename", async () => {
  expect(titles(rowsFor(chat("a")))).toEqual(["New chat", "Under this chat", "Rename…", "Pin", "Archive"]);
  await apply(event("a", "thread.renamed", { title: "Lisbon" }));
  expect(titles(rowsFor(chat("a")))).toContain("Redact title…");
});

test("Rename… asks for a title and posts it; an empty or unchanged one posts nothing", async () => {
  const rename = rowOf(rowsFor(chat("a")), "threads.rename");
  expect(rename.item.ask).toBe("New title");
  await run(rename, "  Lisbon trip ");
  await run(rename, "   ");
  await run(rename, "Plan the trip");
  expect(posted).toEqual([{ path: "/api/threads/a/rename", body: { title: "Lisbon trip" } }]);
});

test("Archive and Restore post the opposite of the chat's state", async () => {
  await run(rowOf(rowsFor(chat("a")), "threads.archive"));
  await apply(event("a", "thread.archived", { archived: true }));
  const restore = rowOf(rowsFor(chat("a")), "threads.archive");
  expect(restore.title).toBe("Restore");
  await run(restore);
  expect(posted).toEqual([
    { path: "/api/threads/a/archive", body: { archived: true } },
    { path: "/api/threads/a/archive", body: { archived: false } },
  ]);
});

test("Redact title… opens the row's own confirm, and only its Redact for good posts", async () => {
  const renamed = event("a", "thread.renamed", { title: "key sk-1" });
  await apply(renamed);
  await run(rowOf(rowsFor(chat("a")), "threads.redact-title"));
  expect(find(dom.container, (node) => node.textContent === "Blank this title and the ones before it, for good?")).toBeDefined();
  expect(posted).toEqual([]);
  await act(async () => reactProps(button("Cancel")).onClick({}));
  expect(posted).toEqual([]);

  await run(rowOf(rowsFor(chat("a")), "threads.redact-title"));
  await act(async () => reactProps(button("Redact for good")).onClick({}));
  expect(posted).toEqual([{ path: "/api/threads/a/redact", body: { eventId: renamed.id, reason: "" } }]);
});

test("the second click of a double-click on Redact for good redacts nothing", async () => {
  const renamed = event("a", "thread.renamed", { title: "key sk-1" });
  await apply(renamed);
  await run(rowOf(rowsFor(chat("a")), "threads.redact-title"));
  await act(async () => reactProps(button("Redact for good")).onClick({ detail: 2 }));
  expect(posted).toEqual([]);
  expect(button("Redact for good")).toBeDefined();

  await act(async () => reactProps(button("Redact for good")).onClick({ detail: 1 }));
  expect(posted).toEqual([{ path: "/api/threads/a/redact", body: { eventId: renamed.id, reason: "" } }]);
});

test("a redact request for another chat leaves this row's confirm closed", async () => {
  await apply(created("b", "Other"));
  await apply(event("a", "thread.renamed", { title: "x" }));
  await apply(event("b", "thread.renamed", { title: "y" }));
  await run(rowOf(rowsFor(chat("b")), "threads.redact-title"));
  const confirms = (thread: string) => find(link(thread).parentNode, (node) => node.textContent === "Redact for good");
  expect(confirms("a")).toBeUndefined();
  expect(confirms("b")).toBeDefined();
});

test("Under this chat opens the New chat panel under that chat, from its row or its tab", async () => {
  await run(rowOf(rowsFor(chat("a")), "threads.under"));
  const panel = () => find(dom.container, (node) => node.attributes?.role === "dialog");
  expect(panel().attributes["aria-label"]).toBe('New chat under "Plan the trip"');
  expect(posted).toEqual([]);

  await apply(created("b", "Other"));
  await run(rowOf(rowsFor(tab("b")), "threads.under-tab"));
  expect(panel().attributes["aria-label"]).toBe('New chat under "Other"');
});

test("Under this chat on a tab shows a hidden sidebar and opens the panel at once", async () => {
  const saved = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value) };
  await act(async () => setSidebarHidden(true));
  expect(link("a")).toBeUndefined();
  await run(rowOf(rowsFor(tab("a")), "threads.under-tab"));
  const panel = find(dom.container, (node) => node.attributes?.role === "dialog");
  expect(panel.attributes["aria-label"]).toBe('New chat under "Plan the trip"');
});

test("Under this chat is hidden on an archived chat and without panes' New chat, and disabled with the route's words", async () => {
  expect(titles(rowsFor(chat("a"), false))).not.toContain("Under this chat");

  await apply(created("deep", "Deep", childOf("a")));
  await apply(created("deeper", "Deeper", { parent: { thread: "deep", by: "owner", depth: 3 } }));
  // The owner can raise children.maxDepth, so the route refuses on send, not the menu.
  expect(rowOf(rowsFor(chat("deeper")), "threads.under").disabled).toBeNull();
  expect(rowOf(rowsFor(chat("deep")), "threads.under").disabled).toBeNull();

  await apply(created("imp", "Imported", { kind: "imported" }));
  expect(rowOf(rowsFor(chat("imp")), "threads.under").disabled).toBe("Imported chats can't have chats under them.");

  await apply(event("a", "thread.archived", { archived: true }));
  expect(titles(rowsFor(chat("a")))).not.toContain("Under this chat");
});

test("a tab of a branch renames its chat; a terminal tab and a side question get nothing", async () => {
  await apply(created("br", "Branch", { branch: { chat: "a", from: "a", after: null } }));
  await apply(created("side", "Side", { kind: "btw" }));
  expect(titles(rowsFor(tab("br")))).toEqual(["New chat", "Under this chat", "Rename…"]);
  await run(rowOf(rowsFor(tab("br")), "threads.rename-tab"), "Renamed");
  expect(posted).toEqual([{ path: "/api/threads/a/rename", body: { title: "Renamed" } }]);

  expect(rowsFor(tab("terminal:7"))).toEqual([]);
  expect(rowsFor(tab("side"))).toEqual([]);
});
