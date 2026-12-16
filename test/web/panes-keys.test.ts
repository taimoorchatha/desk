import { expect, test } from "bun:test";
import { layoutForKey } from "../../src/web/packages/panes/keys.ts";
import { activeThread, collapsed, edgeAt, EMPTY_LAYOUT, leaves, openBeside, openThread, type Layout } from "../../src/web/packages/panes/layout.ts";

const press = (key: string, mods: { metaKey?: boolean; ctrlKey?: boolean } = {}) => ({ key, metaKey: false, ctrlKey: false, ...mods });
const cmd = (key: string) => press(key, { metaKey: true });

function tabsOf(layout: Layout): string[][] {
  return leaves(layout.root).map((leaf) => leaf.tabs.map((tab) => tab.thread));
}

// One pane with a and b (b showing), and c in a pane to its right, focused.
function twoPanes(): Layout {
  return openBeside(openThread(openThread(EMPTY_LAYOUT, "a"), "b"), "c");
}

test("Cmd or Ctrl+\\ moves the focused tab into a new pane on the right", () => {
  const start = layoutForKey(twoPanes(), cmd("1"))!;
  const layout = layoutForKey(start, press("\\", { ctrlKey: true }))!;
  expect(tabsOf(layout)).toEqual([["a"], ["b"], ["c"]]);
  expect(activeThread(layout)).toBe("b");
});

test("Cmd+W closes the focused tab", () => {
  expect(tabsOf(layoutForKey(twoPanes(), cmd("w"))!)).toEqual([["a", "b"]]);
});

test("Cmd+1 to 9 focus a pane by its place, and a pane that isn't there changes nothing", () => {
  const layout = twoPanes();
  expect(activeThread(layoutForKey(layout, cmd("1"))!)).toBe("b");
  expect(activeThread(layoutForKey(layout, cmd("2"))!)).toBe("c");
  expect(layoutForKey(layout, cmd("9"))).toBe(layout);
});

test("Ctrl+Tab cycles the tabs of the focused pane", () => {
  const first = layoutForKey(twoPanes(), cmd("1"))!;
  const cycled = layoutForKey(first, press("Tab", { ctrlKey: true }))!;
  expect(activeThread(cycled)).toBe("a");
  expect(activeThread(layoutForKey(cycled, press("Tab", { ctrlKey: true }))!)).toBe("b");
});

test("other keys are left to the browser", () => {
  expect(layoutForKey(twoPanes(), press("w"))).toBeNull();
  expect(layoutForKey(twoPanes(), cmd("k"))).toBeNull();
  expect(layoutForKey(EMPTY_LAYOUT, cmd("w"))).toBeNull();
});

test("collapsing for a narrow screen shows every tab in one pane, on the focused chat", () => {
  const layout = twoPanes();
  const leaf = collapsed(layout)!;
  expect(leaf.tabs.map((tab) => tab.thread)).toEqual(["a", "b", "c"]);
  expect(leaf.tabs[leaf.active]!.thread).toBe("c");
  expect(leaf.id).toBe(layout.focused);
  expect(collapsed(EMPTY_LAYOUT)).toBeNull();
});

test("a tab dropped near a pane's edge splits that way, and elsewhere joins its tabs", () => {
  const box = { left: 100, top: 0, width: 400, height: 200 };
  expect(edgeAt(110, 100, box)).toBe("left");
  expect(edgeAt(490, 100, box)).toBe("right");
  expect(edgeAt(300, 5, box)).toBe("top");
  expect(edgeAt(300, 190, box)).toBe("bottom");
  expect(edgeAt(300, 100, box)).toBe("middle");
  // In a corner, the nearer edge wins.
  expect(edgeAt(105, 190, box)).toBe("left");
});
