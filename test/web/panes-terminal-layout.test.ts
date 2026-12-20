import { expect, test } from "bun:test";
import {
  activeKey,
  activeThread,
  closeThread,
  collapsed,
  dropMissing,
  EMPTY_LAYOUT,
  itemKey,
  leaves,
  moveThread,
  openTerminal,
  selectThread,
  type Item,
  type Layout,
} from "../../src/web/packages/panes/layout.ts";
import { attachShell, showTerminal } from "../../src/web/packages/panes/keys.ts";
import { parseLayout } from "../../src/web/packages/panes/saved.ts";

const chat = (thread: string): Item => ({ kind: "chat", thread });
const terminal = (id: string): Item => ({ kind: "terminal", id, folder: "/work/desk" });

// One pane holding the given tabs, the first one active.
function paneOf(...tabs: Item[]): Layout {
  return { root: { type: "leaf", id: "p", tabs, active: 0 }, main: "p", focused: "p" };
}
const keysOf = (layout: Layout) => leaves(layout.root).map((leaf) => leaf.tabs.map(itemKey));

test("a chat's key is its thread and a terminal's is terminal:<id>", () => {
  expect(itemKey(chat("t1"))).toBe("t1");
  expect(itemKey(terminal("a1"))).toBe("terminal:a1");
});

test("the focused pane's active tab is a thread only when it is a chat", () => {
  const layout = paneOf(terminal("a1"), chat("t1"));
  expect(activeKey(layout)).toBe("terminal:a1");
  expect(activeThread(layout)).toBeNull();
  expect(activeThread(selectThread(layout, "t1"))).toBe("t1");
});

test("selecting, closing and moving find a terminal tab by its key", () => {
  const layout = paneOf(chat("t1"), terminal("a1"), chat("t2"));
  expect(activeKey(selectThread(layout, "terminal:a1"))).toBe("terminal:a1");
  expect(keysOf(closeThread(layout, "terminal:a1"))).toEqual([["t1", "t2"]]);
  const moved = moveThread(layout, "terminal:a1", "p", "bottom");
  expect(keysOf(moved)).toEqual([["t1", "t2"], ["terminal:a1"]]);
  expect(leaves(moved.root)[1]!.tabs[0]).toEqual(terminal("a1"));
});

test("a terminal tab stays when desk doesn't know it, and an unknown chat goes", () => {
  const layout = paneOf(chat("gone"), terminal("a1"), chat("t1"));
  expect(keysOf(dropMissing(layout, new Set(["t1"])))).toEqual([["terminal:a1", "t1"]]);
});

test("the narrow pane keeps showing the focused terminal among every pane's tabs", () => {
  const shown = collapsed(paneOf(chat("t1"), terminal("a1")))!;
  expect(shown.tabs.map(itemKey)).toEqual(["t1", "terminal:a1"]);
  expect(shown.active).toBe(0);
});

test("a saved layout with a terminal tab reads back as it was", () => {
  const layout = paneOf(chat("t1"), terminal("a1"));
  expect(parseLayout(JSON.stringify(layout))).toEqual(layout);
});

test("a terminal tab without an id or a folder reads as an empty layout", () => {
  const withTab = (tab: unknown) => JSON.stringify({ root: { type: "leaf", id: "p", tabs: [tab], active: 0 }, main: "p", focused: "p" });
  expect(parseLayout(withTab({ kind: "terminal", id: "a1" })).root).toBeNull();
  expect(parseLayout(withTab({ kind: "terminal", folder: "/w" })).root).toBeNull();
  expect(parseLayout(withTab({ kind: "other", thread: "t1" })).root).toBeNull();
});

const opened = (layout: Layout, id = "a1") => openTerminal(layout, id, "/work/desk");

test("a terminal opens below the focused pane, 65/35, with focus", () => {
  const layout = opened(paneOf(chat("t1")));
  expect(layout.root).toMatchObject({ type: "split", direction: "column", ratio: 0.65 });
  expect(keysOf(layout)).toEqual([["t1"], ["terminal:a1"]]);
  expect(layout.focused).toBe(leaves(layout.root)[1]!.id);
  expect(layout.main).toBe("p");
});

test("a terminal opens as a tab when the focused pane shows one", () => {
  const layout = opened(opened(paneOf(chat("t1"))), "b2");
  expect(keysOf(layout)).toEqual([["t1"], ["terminal:a1", "terminal:b2"]]);
  expect(activeKey(layout)).toBe("terminal:b2");
});

test("a terminal that is open gets focus instead of a second tab", () => {
  const layout = opened(paneOf(chat("t1")));
  const back = opened(selectThread(layout, "t1"));
  expect(keysOf(back)).toEqual([["t1"], ["terminal:a1"]]);
  expect(activeKey(back)).toBe("terminal:a1");
});

test("with no panes a terminal opens as the only pane", () => {
  expect(keysOf(opened(EMPTY_LAYOUT))).toEqual([["terminal:a1"]]);
});

test("showTerminal opens a terminal in the mounted shell's layout, and does nothing with no shell", () => {
  let layout = paneOf(chat("t1"));
  showTerminal("a1", "/work/desk");
  attachShell({ layout: () => layout, change: (next) => (layout = next), close() {} });
  showTerminal("a1", "/work/desk");
  attachShell(null);
  expect(keysOf(layout)).toEqual([["t1"], ["terminal:a1"]]);
});
