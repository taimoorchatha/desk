import { expect, test } from "bun:test";
import {
  arrange,
  BAR_PX,
  closeThread,
  EMPTY_LAYOUT,
  focusNth,
  focusPane,
  itemKey,
  leaves,
  minimizePane,
  moveThread,
  openBeside,
  openThread,
  restoreAll,
  restorePane,
  selectThread,
  type Layout,
} from "../../src/web/packages/panes/layout.ts";
import { parseLayout } from "../../src/web/packages/panes/saved.ts";

// Three panes side by side, one chat each, with c focused.
function three(): Layout {
  return openBeside(openBeside(openThread(EMPTY_LAYOUT, "a"), "b"), "c");
}

function leafOf(layout: Layout, thread: string) {
  return leaves(layout.root).find((leaf) => leaf.tabs.some((tab) => itemKey(tab) === thread))!;
}

const minimizedThreads = (layout: Layout) => leaves(layout.root).filter((leaf) => leaf.minimized).map((leaf) => itemKey(leaf.tabs[0]!));

test("a minimized pane keeps its place in the tree, and focus moves to its open neighbour", () => {
  const layout = three();
  const next = minimizePane(layout, leafOf(layout, "c").id);
  expect(leaves(next.root).map((leaf) => itemKey(leaf.tabs[0]!))).toEqual(["a", "b", "c"]);
  expect(minimizedThreads(next)).toEqual(["c"]);
  expect(next.focused).toBe(leafOf(layout, "b").id);
  const restored = restorePane(next, leafOf(layout, "c").id);
  expect(minimizedThreads(restored)).toEqual([]);
  expect(restored.focused).toBe(leafOf(layout, "c").id);
});

test("the last open pane can't be minimized", () => {
  const single = openThread(EMPTY_LAYOUT, "a");
  expect(minimizePane(single, single.focused)).toBe(single);
  let layout = three();
  layout = minimizePane(layout, leafOf(layout, "a").id);
  layout = minimizePane(layout, leafOf(layout, "b").id);
  expect(minimizePane(layout, leafOf(layout, "c").id)).toBe(layout);
  expect(minimizedThreads(layout)).toEqual(["a", "b"]);
});

test("a minimized pane takes focus only by being restored", () => {
  const layout = three();
  const a = leafOf(layout, "a").id;
  const next = minimizePane(layout, a);
  expect(focusPane(next, a)).toBe(next);
  const byNumber = focusNth(next, 0);
  expect(byNumber.focused).toBe(a);
  expect(minimizedThreads(byNumber)).toEqual([]);
});

test("showing or adding a chat in a minimized pane restores it", () => {
  let layout = openThread(EMPTY_LAYOUT, "a");
  const main = layout.main;
  layout = openBeside(layout, "b");
  layout = minimizePane(layout, main);
  expect(minimizedThreads(selectThread(layout, "a"))).toEqual([]);
  const added = openThread(layout, "new");
  expect(leafOf(added, "new").id).toBe(main);
  expect(minimizedThreads(added)).toEqual([]);
  expect(added.focused).toBe(main);
  const moved = moveThread(layout, "b", main, "middle");
  expect(leaves(moved.root)).toHaveLength(1);
  expect(leaves(moved.root)[0]!.minimized).toBe(false);
});

test("closing the last open pane opens a minimized one, so something always shows", () => {
  let layout = openBeside(openThread(EMPTY_LAYOUT, "a"), "b");
  layout = minimizePane(layout, leafOf(layout, "a").id);
  const next = closeThread(layout, "b");
  expect(leaves(next.root)).toHaveLength(1);
  expect(leaves(next.root)[0]!.minimized).toBe(false);
  expect(next.focused).toBe(leafOf(layout, "a").id);
});

test("restoring all opens every minimized pane and leaves focus where it was", () => {
  let layout = three();
  layout = minimizePane(layout, leafOf(layout, "a").id);
  layout = minimizePane(layout, leafOf(layout, "b").id);
  const next = restoreAll(layout);
  expect(minimizedThreads(next)).toEqual([]);
  expect(next.focused).toBe(layout.focused);
  expect(restoreAll(next)).toBe(next);
});

test("minimized panes are saved, and a saved layout with nothing open opens its focused pane", () => {
  let layout = three();
  layout = minimizePane(layout, leafOf(layout, "a").id);
  expect(parseLayout(JSON.stringify(layout))).toEqual(layout);
  const leaf = { type: "leaf", id: "p", tabs: [{ kind: "chat", thread: "a" }], active: 0 };
  expect(parseLayout(JSON.stringify({ root: { ...leaf, minimized: "yes" } }))).toEqual(EMPTY_LAYOUT);
  const allMinimized = parseLayout(JSON.stringify({ root: { ...leaf, minimized: true }, main: "p", focused: "p" }));
  expect(allMinimized.root).toEqual({ ...leaf, minimized: false } as never);
});

const boxOf = (layout: Layout, thread: string) => arrange(layout.root).leaves.find(([leaf]) => itemKey(leaf.tabs[0]!) === thread)![1];

test("a minimized pane is a bar as thick as BAR_PX, and its open sibling takes the rest", () => {
  let layout = three();
  layout = minimizePane(layout, leafOf(layout, "a").id);
  expect(boxOf(layout, "a").width).toEqual({ pct: 0, px: BAR_PX });
  expect(boxOf(layout, "a").height).toEqual({ pct: 100, px: 0 });
  expect(boxOf(layout, "b").left).toEqual({ pct: 0, px: BAR_PX });
  const b = boxOf(layout, "b").width;
  const c = boxOf(layout, "c").width;
  expect(b.pct + c.pct).toBe(100);
  expect(b.px + c.px).toBe(-BAR_PX);
  // Only the split between b and c still has a divider.
  expect(arrange(layout.root).splits).toHaveLength(1);
});

test("in a column the bar runs across, and a split that is all bars stays a bar", () => {
  // row(column(a, c), b)
  const layout = three();
  const stacked = moveThread(layout, "c", leafOf(layout, "a").id, "bottom");
  const down = minimizePane(stacked, leafOf(stacked, "c").id);
  expect(boxOf(down, "c").height).toEqual({ pct: 0, px: BAR_PX });
  const both = minimizePane(down, leafOf(down, "a").id);
  expect(boxOf(both, "a").width).toEqual({ pct: 0, px: BAR_PX });
  expect(boxOf(both, "c").width).toEqual({ pct: 0, px: BAR_PX });
  expect(boxOf(both, "b").width).toEqual({ pct: 100, px: -BAR_PX });
  expect(arrange(both.root).splits).toHaveLength(0);
});

test("every bar in a side that is all bars is BAR_PX thick, however deep the side nests", () => {
  // openBeside nests to the right: t1 | (t2 | (t3 | (t4 | t5)))
  let layout = openThread(EMPTY_LAYOUT, "t1");
  for (const thread of ["t2", "t3", "t4", "t5"]) layout = openBeside(layout, thread);
  for (const thread of ["t2", "t3", "t4", "t5"]) layout = minimizePane(layout, leafOf(layout, thread).id);
  expect(boxOf(layout, "t1").width).toEqual({ pct: 100, px: -4 * BAR_PX });
  for (const thread of ["t2", "t3", "t4", "t5"]) expect(boxOf(layout, thread).width).toEqual({ pct: 0, px: BAR_PX });
  expect(boxOf(layout, "t5").left).toEqual({ pct: 100, px: -BAR_PX });
});

test("bars stacked across a split share one bar's thickness and the length evenly", () => {
  // t1 | (column(t2, t3) | t4), with every pane but t1 minimized
  let layout = openBeside(openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2"), "t4");
  layout = moveThread(openThread(layout, "t3"), "t3", leafOf(layout, "t2").id, "bottom");
  for (const thread of ["t2", "t3", "t4"]) layout = minimizePane(layout, leafOf(layout, thread).id);
  expect(boxOf(layout, "t1").width).toEqual({ pct: 100, px: -2 * BAR_PX });
  for (const thread of ["t2", "t3", "t4"]) expect(boxOf(layout, thread).width).toEqual({ pct: 0, px: BAR_PX });
  expect(boxOf(layout, "t2").height).toEqual({ pct: 50, px: 0 });
  expect(boxOf(layout, "t3").top).toEqual({ pct: 50, px: 0 });
});
