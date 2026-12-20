import { afterEach, expect, test } from "bun:test";
import { closeThread, EMPTY_LAYOUT, itemKey, leaves, minimizePane, openAt, openBeside, openTerminal, openThread, resize, type Layout } from "../../src/web/packages/panes/layout.ts";
import { dropGone, EMPTY_LIST, expand, fold, loadList, markSeen, maximize, parseList, rows, saveList, type ListState } from "../../src/web/packages/panes/list.ts";

afterEach(() => {
  delete (globalThis as any).localStorage;
});

// row(a | column(b, c | terminal d)), its ratio moved and a's pane minimized.
function fourPanes(): Layout {
  const ab = openBeside(openThread(EMPTY_LAYOUT, "a"), "b");
  const abc = openAt(ab, "c", ab.focused, "middle");
  const withTerminal = openTerminal(abc, "d", "/home/me/proj");
  const resized = resize(withTerminal, withTerminal.root!.id, 0.3);
  return minimizePane(resized, leaves(resized.root)[0]!.id);
}

test("rows are every pane's tabs in reading order, minimized panes' too", () => {
  const layout = fourPanes();
  expect(rows(layout).map((row) => row.key)).toEqual(["a", "b", "c", "terminal:d"]);
  expect(rows(layout)[0]!.leaf).toBe(leaves(layout.root)[0]!.id);
  expect(rows(layout)[2]!.leaf).toBe(rows(layout)[1]!.leaf);
  expect(rows(EMPTY_LAYOUT)).toEqual([]);
});

test("expanding a fourth row folds the one expanded longest ago", () => {
  let list = expand(expand(expand(EMPTY_LIST, "a"), "b"), "c");
  expect(list.expanded).toEqual(["a", "b", "c"]);
  expect(expand(list, "b")).toBe(list);
  list = expand(list, "d");
  expect(list.expanded).toEqual(["b", "c", "d"]);
  expect(fold(list, "c").expanded).toEqual(["b", "d"]);
  expect(fold(list, "a")).toBe(list);
});

test("exactly one row is maximized at a time", () => {
  const one = maximize(EMPTY_LIST, "a");
  expect(one.maximized).toBe("a");
  expect(maximize(one, "b").maximized).toBe("b");
  expect(maximize(one, null).maximized).toBeNull();
  expect(maximize(one, "a")).toBe(one);
});

test("seen keeps the last reply the owner saw in each row", () => {
  const list = markSeen(markSeen(EMPTY_LIST, "a", "e1"), "b", "e2");
  expect(markSeen(list, "a", "e3").seen).toEqual({ a: "e3", b: "e2" });
  expect(markSeen(list, "a", "e1")).toBe(list);
});

test("a closed tab's key leaves expanded, maximized and seen", () => {
  const layout = fourPanes();
  const list: ListState = { expanded: ["a", "b", "terminal:d"], maximized: "b", seen: { a: "e1", b: "e2" } };
  expect(dropGone(list, layout)).toBe(list);
  const closed = closeThread(layout, "b");
  expect(dropGone(list, closed)).toEqual({ expanded: ["a", "terminal:d"], maximized: null, seen: { a: "e1" } });
});

test("the list's changes never touch the layout: splits, ratios and the minimized pane come back equal", () => {
  const layout = fourPanes();
  const before = JSON.stringify(layout);
  let list = EMPTY_LIST;
  for (const row of rows(layout)) list = expand(list, row.key);
  list = maximize(fold(list, "b"), "c");
  list = markSeen(maximize(list, null), "a", "e1");
  list = dropGone(list, layout);
  expect(JSON.stringify(layout)).toBe(before);
  expect(leaves(layout.root).map((leaf) => leaf.minimized === true)).toEqual([true, false, false]);
  expect(list).toEqual({ expanded: ["c", "terminal:d"], maximized: null, seen: { a: "e1" } });
  expect(rows(layout).map((row) => itemKey(row.item))).toEqual(["a", "b", "c", "terminal:d"]);
});

test("the list is saved under desk.list and read back checked", () => {
  const saved = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  expect(loadList()).toEqual(EMPTY_LIST);
  const list: ListState = { expanded: ["a", "b"], maximized: "a", seen: { a: "e1" } };
  saveList(list);
  expect(JSON.parse(saved.get("desk.list")!)).toEqual(list);
  expect(loadList()).toEqual(list);
  expect(parseList("{not json")).toEqual(EMPTY_LIST);
  expect(parseList(JSON.stringify({ ...list, expanded: [1] }))).toEqual(EMPTY_LIST);
  expect(parseList(JSON.stringify({ ...list, maximized: 3 }))).toEqual(EMPTY_LIST);
  expect(parseList(JSON.stringify({ ...list, seen: { a: 1 } }))).toEqual(EMPTY_LIST);
  expect(parseList(JSON.stringify({ ...list, seen: [] }))).toEqual(EMPTY_LIST);
  expect(parseList(JSON.stringify({ ...list, expanded: ["a", "b", "c", "d"] })).expanded).toEqual(["b", "c", "d"]);
});
