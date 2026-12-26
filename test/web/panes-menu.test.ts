// Panes' New chat, placed by a pane: the palette's five commands, which make a
// chat at once in the focused tab's folder and open it on that pane's side;
// and panes' items in the right-click menu on a chat, a tab and a pane.
import { afterEach, beforeEach, expect, test } from "bun:test";
import "../../src/web/packages/index.ts";
import { commandById } from "../../src/web/keys.ts";
import { buildMenu, type ItemRow, type Row } from "../../src/web/packages/context/build.ts";
import type { MenuTarget } from "../../src/web/packages/context/item.ts";
import { registryNow } from "../../src/web/packages/context/menu.tsx";
import { attachShell } from "../../src/web/packages/panes/keys.ts";
import { newChatCommands } from "../../src/web/packages/panes/menu.ts";
import { activeThread, EMPTY_LAYOUT, itemKey, leaves, openAt, openBeside, openTerminal, openThread, type Layout, type Pane } from "../../src/web/packages/panes/layout.ts";
import { contributionsOf, type Command, type Keybinding } from "../../src/web/slots.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { created } from "./children-kit.tsx";

const realFetch = globalThis.fetch;
let posted: { path: string; body: unknown }[];
let current: Layout;
let narrow: boolean;
let store: Store;
let made: number;
let closed: string[];

function shape(pane: Pane | null): string {
  if (!pane) return "empty";
  if (pane.type === "leaf") return pane.tabs.map((tab, i) => (i === pane.active ? `*${itemKey(tab)}` : itemKey(tab))).join(",");
  return `${pane.direction}(${shape(pane.first)} | ${shape(pane.second)})`;
}

beforeEach(() => {
  posted = [];
  made = 0;
  closed = [];
  narrow = false;
  (globalThis as any).location = { hash: "" };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    posted.push({ path, body: JSON.parse(String(init?.body)) });
    made += 1;
    return Response.json({ id: `n${made}` });
  }) as any;
  store = createStore();
  store.apply({ type: "event", event: created("a", "A", { workspace: "/work/a" }) });
  store.apply({ type: "event", event: created("b", "B", { workspace: "/work/b" }) });
  current = openBeside(openThread(EMPTY_LAYOUT, "a"), "b");
  attachShell({ layout: () => current, change: (next) => void (current = next), close: (key) => void closed.push(key), narrow: () => narrow });
});

afterEach(() => {
  attachShell(null);
  globalThis.fetch = realFetch;
  delete (globalThis as any).location;
});

const command = (id: string) => newChatCommands.find((each) => each.id === id)!;
const run = (id: string) => command(id).run({ store, thread: "a" }, "");

test("the five commands are New chat on each side of the focused pane and as a tab", () => {
  expect(newChatCommands.map((each) => [each.id, each.title])).toEqual([
    ["panes.new-right", "New chat on the right"],
    ["panes.new-left", "New chat on the left"],
    ["panes.new-above", "New chat above"],
    ["panes.new-below", "New chat below"],
    ["panes.new-tab", "New chat as a tab"],
  ]);
});

test("the panes package lists them as commands, with no keys, so the palette offers them", () => {
  const ids = (contributionsOf("command") as Command[]).map((each) => each.id);
  for (const each of newChatCommands) expect(ids).toContain(each.id);
  const bound = (contributionsOf("keybinding") as Keybinding[]).map((each) => each.command);
  expect(bound.filter((id) => id.startsWith("panes.new-"))).toEqual([]);
});

test("each makes a chat in the focused chat's folder and opens it on that side of the focused pane", async () => {
  const start = current;
  const expected: [string, string][] = [
    ["panes.new-right", "row(*a | row(*b | *n1))"],
    ["panes.new-left", "row(*a | row(*n2 | *b))"],
    ["panes.new-above", "row(*a | column(*n3 | *b))"],
    ["panes.new-below", "row(*a | column(*b | *n4))"],
    ["panes.new-tab", "row(*a | b,*n5)"],
  ];
  for (const [id, drawn] of expected) {
    current = start;
    expect(await run(id)).toBeUndefined();
    expect(shape(current.root)).toBe(drawn);
    expect(activeThread(current)).toBe(`n${made}`);
  }
  expect(posted).toEqual(expected.map(() => ({ path: "/api/threads", body: { workspace: "/work/b" } })));
});

test("the folder follows the chat's current folder, and a terminal's own", async () => {
  store.apply({ type: "event", event: { ...created("b", "B"), type: "thread.workspace_changed", data: { workspace: "/moved", previous: "/work/b", by: "owner" } } });
  await run("panes.new-tab");
  current = openTerminal(current, "x1", "/term/dir");
  await run("panes.new-tab");
  expect(posted.map((each) => each.body)).toEqual([{ workspace: "/moved" }, { workspace: "/term/dir" }]);
});

test("with nothing open the chat starts in Settings' default folder, in the first pane", async () => {
  current = EMPTY_LAYOUT;
  await run("panes.new-right");
  expect(posted[0]!.body).toEqual({});
  expect(shape(current.root)).toBe("*n1");
});

// A record continued in place is its chat's (#127): the chat's tab moves.
test("Open in a new pane on a record continued in place moves its chat's tab", async () => {
  const imported = { source: "codex", id: "r1", batch: "b1", format: 1 };
  store.apply({ type: "event", event: created("r1", "Record", { kind: "imported", provider: "imported", imported }) });
  store.apply({ type: "event", event: created("k", "Record", { continues: { record: "r1", through: "m1", how: "whole", inPlace: true } }) });
  current = openThread(openThread(EMPTY_LAYOUT, "b"), "k");
  await choose(rowOf(rowsFor(chat("r1")), "Open in a new pane"));
  expect(shape(current.root)).toBe("row(*b | *k)");
});

test("too narrow for side-by-side panes, the four sides refuse and As a tab still works", async () => {
  narrow = true;
  for (const id of ["panes.new-right", "panes.new-left", "panes.new-above", "panes.new-below"]) {
    expect(await run(id)).toBe("The window is too narrow for panes side by side.");
  }
  expect(posted).toEqual([]);
  await run("panes.new-tab");
  expect(leaves(current.root).flatMap((leaf) => leaf.tabs.map(itemKey))).toContain("n1");
});

test("with no pane shell on the page, the new chat opens through the URL", async () => {
  attachShell(null);
  await run("panes.new-right");
  expect(location.hash).toBe("#t-n1");
});

test("a refusal from desk is thrown with its words, and nothing opens", async () => {
  globalThis.fetch = (async () => Response.json({ error: "That folder doesn't exist." }, { status: 400 })) as any;
  const before = shape(current.root);
  await expect(run("panes.new-right")).rejects.toThrow("That folder doesn't exist.");
  expect(shape(current.root)).toBe(before);
});

// The menu's rows for a target, as the context package builds them from every
// package's items, with the URL on chat a. Keys are written as on a Mac.
function rowsFor(target: MenuTarget): Row[] {
  return buildMenu({ target, element: {} as Element }, { store, thread: "a" }, registryNow(), true);
}
const itemRows = (rows: Row[]): ItemRow[] => rows.filter((row): row is ItemRow => row.kind === "item");
// One level as titles, "-" for a separator.
const drawn = (rows: Row[]) => rows.map((row) => (row.kind === "item" ? row.title : "-"));
const rowOf = (rows: Row[], title: string, under?: string): ItemRow => {
  const level = under ? rowOf(rows, under).children : rows;
  return itemRows(level).find((row) => row.title === title)!;
};
// As the menu runs an item: its own run, or its command with the target's thread.
async function choose(row: ItemRow): Promise<unknown> {
  if (row.item.run) return row.item.run(row.ctx, "");
  return commandById(row.item.command!)!.run({ store: row.ctx.store, thread: row.ctx.thread }, "");
}
const leafOf = (key: string) => leaves(current.root).find((leaf) => leaf.tabs.some((tab) => itemKey(tab) === key))!.id;
const chat = (thread: string): MenuTarget => ({ kind: "chat", thread });
const tab = (key: string): MenuTarget => ({ kind: "tab", key, leaf: leafOf(key) });
const pane = (leaf: string): MenuTarget => ({ kind: "pane", leaf });

test("a chat offers Open in a new pane and New chat, whose five places come before Under this chat", () => {
  const rows = rowsFor(chat("a"));
  expect(drawn(rows).slice(0, 3)).toEqual(["Open in a new pane", "-", "New chat"]);
  expect(drawn(rowOf(rows, "New chat").children)).toEqual(["Right", "Left", "Above", "Below", "As a tab", "-", "Under this chat"]);
});

test("New chat on a chat starts in its folder, beside the pane that shows it", async () => {
  current = openThread(current, "c");
  await choose(rowOf(rowsFor(chat("a")), "Below", "New chat"));
  expect(posted[0]!.body).toEqual({ workspace: "/work/a" });
  expect(shape(current.root)).toBe("row(column(a,*c | *n1) | *b)");
  expect(activeThread(current)).toBe("n1");
});

test("New chat on a chat with no tab goes by the focused pane", async () => {
  store.apply({ type: "event", event: created("z", "Z", { workspace: "/work/z" }) });
  await choose(rowOf(rowsFor(chat("z")), "As a tab", "New chat"));
  expect(posted[0]!.body).toEqual({ workspace: "/work/z" });
  expect(shape(current.root)).toBe("row(*a | b,*n1)");
});

test("Open in a new pane opens the chat as a Cmd-click on its row does", async () => {
  store.apply({ type: "event", event: created("z", "Z") });
  const expected = shape(openBeside(current, "z").root);
  await choose(rowOf(rowsFor(chat("z")), "Open in a new pane"));
  expect(shape(current.root)).toBe(expected);
});

// The row is the chat, so a chat open on a branch moves that branch's tab, as
// Cmd-click on the row does, rather than opening the chat a second time.
test("Open in a new pane on a chat open on a branch moves the branch's tab", async () => {
  const branch = { chat: "a", from: "a", after: "e1", through: "e1", how: "after" };
  store.apply({ type: "event", event: created("a2", "Ferry", { branch }) });
  current = openThread(openThread(EMPTY_LAYOUT, "b"), "a2");
  await choose(rowOf(rowsFor(chat("a")), "Open in a new pane"));
  expect(shape(current.root)).toBe("row(*b | *a2)");
});

test("too narrow for side-by-side panes, the four sides are disabled with the reason, and As a tab is not", () => {
  narrow = true;
  const places = rowOf(rowsFor(chat("a")), "New chat").children;
  const reasons = itemRows(places).map((row) => [row.title, row.disabled]);
  const reason = "The window is too narrow for panes side by side.";
  expect(reasons.slice(0, 5)).toEqual([
    ["Right", reason],
    ["Left", reason],
    ["Above", reason],
    ["Below", reason],
    ["As a tab", null],
  ]);
});

test("a shown tab's layout items run the pane keys' commands and show their keys, Alt+W for Close tab", () => {
  const rows = rowsFor(tab("b"));
  expect(drawn(rows)).toEqual(["New chat", "-", "Rename…", "-", "Split", "Minimize pane", "Close tab"]);
  expect(drawn(rowOf(rows, "Split").children)).toEqual(["Right", "Down", "Left", "Up"]);
  const close = rowOf(rows, "Close tab");
  expect([close.item.command, close.shortcut]).toEqual(["panes.close", { text: "⌥W", aria: "Alt+W" }]);
  expect(rowOf(rows, "Right", "Split").item.command).toBe("panes.split-right");
  expect(rowOf(rows, "Minimize pane").item.command).toBe("panes.minimize");
});

test("on a tab that isn't shown, the same items act on that tab and show no key, which would act on another", async () => {
  // row(a,*c | *b): a shares its pane with c, so Split has somewhere to take it.
  current = openBeside(openThread(openThread(EMPTY_LAYOUT, "a"), "c"), "b");
  const rows = rowsFor(tab("a"));
  const close = rowOf(rows, "Close tab");
  expect([close.item.command, close.shortcut]).toEqual([undefined, null]);
  await choose(close);
  expect(closed).toEqual(["a"]);
  await choose(rowOf(rows, "Right", "Split"));
  expect(shape(current.root)).toBe("row(row(*c | *a) | *b)");
});

test("Close tab on the shown tab closes it through the shell, which asks where its package says so", async () => {
  await choose(rowOf(rowsFor(tab("b")), "Close tab"));
  expect(closed).toEqual(["b"]);
});

test("Split moves the tab to that side of its pane, and is disabled on the only tab of the only pane", async () => {
  current = openThread(openThread(EMPTY_LAYOUT, "a"), "b");
  await choose(rowOf(rowsFor(tab("a")), "Down", "Split"));
  expect(shape(current.root)).toBe("column(*b | *a)");
  current = openThread(EMPTY_LAYOUT, "a");
  expect(rowOf(rowsFor(tab("a")), "Split").disabled).toBe("This is the pane's only tab.");
});

test("too narrow for side-by-side panes, as in a phone's list, Split is disabled with the reason", () => {
  // b's pane holds b and c, so only the width disables Split.
  current = openAt(current, "c", leafOf("b"), "middle");
  expect(rowOf(rowsFor(tab("b")), "Split").disabled).toBeNull();
  narrow = true;
  expect(rowOf(rowsFor(tab("b")), "Split").disabled).toBe("The window is too narrow for panes side by side.");
});

test("with Layout: List on a wide window, Split and the four sides are disabled, saying why", async () => {
  current = openAt(current, "c", leafOf("b"), "middle");
  (globalThis as any).localStorage = { getItem: (key: string) => (key === "desk.layout.mode" ? "list" : null) };
  try {
    const reason = "The list shows one row per tab. Choose Layout: Panes in Settings to split.";
    expect(rowOf(rowsFor(tab("b")), "Split").disabled).toBe(reason);
    expect(await run("panes.new-right")).toBe(reason);
    expect(await run("panes.new-tab")).not.toBe(reason);
  } finally {
    delete (globalThis as any).localStorage;
  }
});

test("Split is disabled on a pane's only tab beside another pane, as on the only pane's", () => {
  // row(*a | *b): each pane holds one tab.
  expect(rowOf(rowsFor(tab("b")), "Split").disabled).toBe("This is the pane's only tab.");
  current = openAt(current, "c", leafOf("b"), "middle");
  expect(rowOf(rowsFor(tab("b")), "Split").disabled).toBeNull();
});

test("Minimize pane minimizes the tab's pane, and is gone where the pane's – button is", async () => {
  await choose(rowOf(rowsFor(tab("a")), "Minimize pane"));
  expect(leaves(current.root).find((leaf) => leaf.id === leafOf("a"))!.minimized).toBe(true);
  expect(rowOf(rowsFor(tab("b")), "Minimize pane")).toBeUndefined();
  current = openBeside(openThread(EMPTY_LAYOUT, "a"), "b");
  narrow = true;
  expect(rowOf(rowsFor(tab("a")), "Minimize pane")).toBeUndefined();
});

test("a terminal's tab starts a new chat in the terminal's folder, by its pane, and has no chat items", async () => {
  current = openTerminal(current, "x1", "/term/dir");
  const rows = rowsFor(tab("terminal:x1"));
  expect(drawn(rows)).toEqual(["New chat", "-", "Split", "Minimize pane", "Close tab"]);
  await choose(rowOf(rows, "Right", "New chat"));
  expect(posted[0]!.body).toEqual({ workspace: "/term/dir" });
  expect(shape(current.root)).toBe("row(*a | column(*b | row(*terminal:x1 | *n1)))");
});

test("a pane's empty space offers New chat, Restore minimized panes and Minimize pane", async () => {
  const rows = rowsFor(pane(current.focused));
  expect(drawn(rows)).toEqual(["New chat", "-", "Restore minimized panes", "Minimize pane"]);
  const restore = rowOf(rows, "Restore minimized panes");
  expect([restore.disabled, restore.shortcut?.text]).toEqual(["No pane is minimized.", "⌥⇧M"]);
  await choose(rowOf(rows, "Above", "New chat"));
  expect(posted[0]!.body).toEqual({ workspace: "/work/b" });
  expect(shape(current.root)).toBe("row(*a | column(*n1 | *b))");
});

test("Restore minimized panes restores them, and Minimize pane minimizes a pane that isn't focused", async () => {
  const other = leafOf("a");
  await choose(rowOf(rowsFor(pane(other)), "Minimize pane"));
  expect(leaves(current.root).find((leaf) => leaf.id === other)!.minimized).toBe(true);
  await choose(rowOf(rowsFor(pane(current.focused)), "Restore minimized panes"));
  expect(leaves(current.root).some((leaf) => leaf.minimized)).toBe(false);
});

test("the main area with nothing open offers New chat in Settings' default folder, and Restore disabled", async () => {
  current = EMPTY_LAYOUT;
  const rows = rowsFor(pane(""));
  expect(drawn(rows)).toEqual(["New chat", "-", "Restore minimized panes"]);
  await choose(rowOf(rows, "Left", "New chat"));
  expect(posted[0]!.body).toEqual({});
  expect(shape(current.root)).toBe("*n1");
});

test("with no pane shell on the page, panes adds nothing to any menu", () => {
  attachShell(null);
  const onChat = drawn(rowsFor(chat("a")));
  expect(onChat).not.toContain("Open in a new pane");
  expect(onChat).not.toContain("New chat");
  expect(drawn(rowsFor(pane("")))).toEqual([]);
});
