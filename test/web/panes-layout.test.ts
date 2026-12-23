import { expect, test } from "bun:test";
import {
  activeThread,
  arrange,
  closeThread,
  dropMissing,
  EMPTY_LAYOUT,
  focusPane,
  itemKey,
  joinChatTab,
  leaves,
  moveThread,
  openAt,
  openBeside,
  openThread,
  resize,
  selectThread,
  minimizePane,
  switchThread,
  type Layout,
  type Pane,
  type Split,
} from "../../src/web/packages/panes/layout.ts";

// Draws a tree as text: a leaf is its threads with the active one starred,
// a split is row(...) or column(...).
function shape(pane: Pane | null): string {
  if (!pane) return "empty";
  if (pane.type === "leaf") return pane.tabs.map((tab, i) => (i === pane.active ? `*${itemKey(tab)}` : itemKey(tab))).join(",");
  return `${pane.direction}(${shape(pane.first)} | ${shape(pane.second)})`;
}

// Every leaf has a tab and an active one in range, no chat is open twice, and
// main and focused name leaves that exist.
function expectValid(layout: Layout) {
  const all = leaves(layout.root);
  const threads = all.flatMap((leaf) => leaf.tabs.map((tab) => itemKey(tab)));
  expect(new Set(threads).size).toBe(threads.length);
  for (const leaf of all) {
    expect(leaf.tabs.length).toBeGreaterThan(0);
    expect(leaf.active).toBeGreaterThanOrEqual(0);
    expect(leaf.active).toBeLessThan(leaf.tabs.length);
  }
  const ids = all.map((leaf) => leaf.id);
  if (ids.length === 0) return expect(layout).toEqual(EMPTY_LAYOUT);
  expect(ids).toContain(layout.main);
  expect(ids).toContain(layout.focused);
}

function open(...threads: string[]): Layout {
  return threads.reduce((layout, thread) => openThread(layout, thread), EMPTY_LAYOUT);
}

function leafOf(layout: Layout, thread: string): string {
  return leaves(layout.root).find((leaf) => leaf.tabs.some((tab) => itemKey(tab) === thread))!.id;
}

test("opening chats adds tabs to the main pane, and opening an open one focuses it", () => {
  let layout = open("a", "b", "c");
  expect(shape(layout.root)).toBe("a,b,*c");
  layout = openThread(layout, "a");
  expect(shape(layout.root)).toBe("*a,b,c");
  expectValid(layout);
});

// b1 and b2 are branches of chat c, so a tab that shows one of them is c's tab.
const chatOf = (thread: string) => (["b1", "b2"].includes(thread) ? "c" : thread);

test("opening a chat open on another branch shows it in that tab, and opens nothing new", () => {
  const layout = openBeside(open("b1", "x"), "y");
  const next = openThread(layout, "c", chatOf);
  expect(shape(next.root)).toBe("row(*c,x | *y)");
  expect(activeThread(next)).toBe("c");
  expectValid(next);
  // Without chatOf every thread is its own chat, as before.
  expect(shape(openThread(layout, "c").root)).toBe("row(b1,x,*c | *y)");
});

// A page load opens the URL's thread before the replay says which chat it is in.
test("a thread opened before its chat was known joins the tab its chat already had", () => {
  const loaded = openThread(openBeside(open("b1", "x"), "y"), "c");
  const next = joinChatTab(loaded, "c", chatOf);
  expect(shape(next.root)).toBe("row(*c,x | *y)");
  expect(activeThread(next)).toBe("c");
  expectValid(next);
  // With no other tab of its chat, or no tab of its own, nothing moves.
  expect(joinChatTab(loaded, "x", chatOf)).toBe(loaded);
  expect(joinChatTab(loaded, "b2", chatOf)).toBe(loaded);
});

test("a chat's tab in a minimized pane is restored and focused, on the tab the chat is in", () => {
  const layout = openThread(openBeside(open("a", "b1"), "y"), "a");
  const minimized = minimizePane(layout, leafOf(layout, "a"));
  for (const thread of ["b1", "b2"]) {
    const next = openThread(minimized, thread, chatOf);
    const holder = leaves(next.root).find((leaf) => leaf.id === leafOf(layout, "a"))!;
    expect(holder.minimized).toBe(false);
    expect(next.focused).toBe(holder.id);
    expect(shape(next.root)).toBe(`row(a,*${thread} | *y)`);
  }
});

test("of two tabs holding one chat's branches, the focused pane's shows the branch asked for", () => {
  const layout = openBeside(open("b1"), "b2");
  const next = openThread(layout, "c", chatOf);
  expect(shape(next.root)).toBe("row(*b1 | *c)");
  expect(next.focused).toBe(layout.focused);
});

test("opening beside a chat open in a pane of many tabs moves its tab, never copies it", () => {
  const layout = openBeside(open("a", "b"), "y");
  const moved = openBeside(selectThread(layout, "y"), "a");
  const tabs = leaves(moved.root).flatMap((leaf) => leaf.tabs.map(itemKey));
  expect(tabs.filter((key) => key === "a")).toEqual(["a"]);
  expect(shape(moved.root)).toBe("row(row(*b | *a) | *y)");
  expect(activeThread(moved)).toBe("a");
  expectValid(moved);
});

test("opening beside splits the focused pane to the right, and focuses the new pane", () => {
  const layout = openBeside(open("a"), "b");
  expect(shape(layout.root)).toBe("row(*a | *b)");
  expect(activeThread(layout)).toBe("b");
  expect(openBeside(layout, "a")).toEqual(focusPane(layout, leafOf(layout, "a")));
  expectValid(layout);
});

test("opening beside a chat that shares its pane splits it out to the right", () => {
  const layout = openBeside(open("a", "b"), "a");
  expect(shape(layout.root)).toBe("row(*b | *a)");
  expect(activeThread(layout)).toBe("a");
  expect(layout.focused).toBe(leafOf(layout, "a"));
  expectValid(layout);
});

test("opening beside a pane's only tab only selects it", () => {
  const layout = openThread(openBeside(open("a"), "b"), "c");
  const selected = openBeside(layout, "b");
  expect(shape(selected.root)).toBe(shape(layout.root));
  expect(activeThread(selected)).toBe("b");
});

test("new chats keep opening in the main pane, not the focused one", () => {
  const layout = openThread(openBeside(open("a"), "b"), "c");
  expect(shape(layout.root)).toBe("row(a,*c | *b)");
  expect(activeThread(layout)).toBe("c");
});

test("moving a tab onto an edge splits that way, and onto the middle joins the tabs", () => {
  let layout = open("a", "b");
  const first = layout.main;
  layout = moveThread(layout, "b", first, "bottom");
  expect(shape(layout.root)).toBe("column(*a | *b)");
  layout = moveThread(layout, "b", first, "left");
  expect(shape(layout.root)).toBe("row(*b | *a)");
  layout = moveThread(layout, "b", first, "middle");
  expect(shape(layout.root)).toBe("a,*b");
  expect(layout.focused).toBe(first);
  expectValid(layout);
});

test("a pane's only tab dropped on its own edge moves the pane there, keeping its share", () => {
  const beside = openBeside(open("a"), "b");
  const layout = resize(beside, beside.root!.id, 0.7);
  const pane = leafOf(layout, "b");
  const below = moveThread(layout, "b", pane, "bottom");
  expect(shape(below.root)).toBe("column(*a | *b)");
  expect((below.root as Split).ratio).toBeCloseTo(0.7);
  const left = moveThread(layout, "b", pane, "left");
  expect(shape(left.root)).toBe("row(*b | *a)");
  expect((left.root as Split).ratio).toBeCloseTo(0.3);
  expect(left.focused).toBe(pane);
  expectValid(left);
});

test("closing the last tab of a pane removes the pane, and main moves to a pane left", () => {
  let layout = openBeside(openBeside(open("a"), "b"), "c");
  expect(shape(layout.root)).toBe("row(*a | row(*b | *c))");
  layout = closeThread(layout, "b");
  expect(shape(layout.root)).toBe("row(*a | *c)");
  layout = closeThread(layout, "a");
  expect(shape(layout.root)).toBe("*c");
  expect(layout.main).toBe(leafOf(layout, "c"));
  expectValid(layout);
  expect(closeThread(layout, "c")).toEqual(EMPTY_LAYOUT);
});

test("closing the active tab activates its neighbour", () => {
  expect(shape(closeThread(open("a", "b", "c"), "c").root)).toBe("a,*b");
  expect(shape(closeThread(openThread(open("a", "b", "c"), "a"), "a").root)).toBe("*b,c");
});

test("dropping missing threads keeps a valid tree", () => {
  const layout = dropMissing(openBeside(open("a", "gone"), "b"), new Set(["a", "b"]));
  expect(shape(layout.root)).toBe("row(*a | *b)");
  expectValid(layout);
});

test("a divider's ratio stays between a tenth and nine tenths", () => {
  const layout = openBeside(open("a"), "b");
  const split = layout.root!.id;
  expect((resize(layout, split, 0.02).root as { ratio: number }).ratio).toBe(0.1);
  expect((resize(layout, split, 0.7).root as { ratio: number }).ratio).toBe(0.7);
});

test("arranging the tree gives each pane and split its box, in percent of the whole", () => {
  const layout = openBeside(openBeside(open("a"), "b"), "c");
  const outer = layout.root as Split;
  const placed = arrange(resize(layout, outer.id, 0.6).root);
  const boxOf = (thread: string) => placed.leaves.find(([leaf]) => itemKey(leaf.tabs[0]!) === thread)![1];
  const pct = (pct: number) => ({ pct, px: 0 });
  expect(boxOf("a")).toEqual({ left: pct(0), top: pct(0), width: pct(60), height: pct(100) });
  expect(boxOf("b")).toEqual({ left: pct(60), top: pct(0), width: pct(20), height: pct(100) });
  expect(boxOf("c")).toEqual({ left: pct(80), top: pct(0), width: pct(20), height: pct(100) });
  expect(placed.splits.map(([split, box]) => [split.id === outer.id, box.left.pct, box.width.pct])).toEqual([[true, 0, 100], [false, 60, 40]]);
  expect(arrange(null)).toEqual({ leaves: [], splits: [] });
});

test("switching replaces the tab's thread in place and keeps its place and the other tabs", () => {
  const layout = open("a", "b", "c");
  const leaf = leaves(layout.root)[0]!;
  const next = switchThread(selectThread(layout, "b"), leaf.id, "b", "b2");
  expect(shape(next.root)).toBe("a,*b2,c");
  expectValid(next);
});

test("switching a tab that isn't the selected one selects it", () => {
  const layout = open("a", "b", "c");
  const next = switchThread(layout, layout.main, "a", "a2");
  expect(shape(next.root)).toBe("*a2,b,c");
});

test("switching to a thread that is open elsewhere focuses it, and from a tab that isn't there opens a tab", () => {
  const layout = openBeside(open("a"), "b");
  const [left, right] = leaves(layout.root);
  expect(shape(switchThread(layout, left!.id, "a", "b").root)).toBe(shape(layout.root));
  expect(activeThread(switchThread(layout, left!.id, "a", "b"))).toBe("b");
  expect(shape(switchThread(layout, right!.id, "gone", "c").root)).toBe("row(a,*c | *b)");
});

// openAt places a chat that isn't open yet, as the right-click menu's New chat does.
test("openAt splits a new chat off each edge of a pane of one tab, and focuses it", () => {
  const layout = open("a");
  const pane = layout.main;
  const expected = { right: "row(*a | *n)", left: "row(*n | *a)", top: "column(*n | *a)", bottom: "column(*a | *n)" } as const;
  for (const [edge, drawn] of Object.entries(expected)) {
    const next = openAt(layout, "n", pane, edge as keyof typeof expected);
    expect(shape(next.root)).toBe(drawn);
    expect(activeThread(next)).toBe("n");
    expect(next.main).toBe(pane);
    expectValid(next);
  }
});

test("openAt in a pane of many tabs splits that pane alone, or adds a tab to it", () => {
  const layout = openBeside(open("a", "b"), "c");
  const pane = leafOf(layout, "a");
  const below = openAt(layout, "n", pane, "bottom");
  expect(shape(below.root)).toBe("row(column(a,*b | *n) | *c)");
  expectValid(below);
  const tab = openAt(layout, "n", pane, "middle");
  expect(shape(tab.root)).toBe("row(a,b,*n | *c)");
  expect(tab.focused).toBe(pane);
  expect(activeThread(tab)).toBe("n");
  expectValid(tab);
});

test("openAt with nothing open makes the first pane, on any edge", () => {
  for (const edge of ["right", "middle"] as const) {
    const next = openAt(EMPTY_LAYOUT, "n", "", edge);
    expect(shape(next.root)).toBe("*n");
    expectValid(next);
  }
});
