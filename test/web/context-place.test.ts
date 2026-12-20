// A menu never goes off-screen: it flips at each edge with 8 px to spare,
// scrolls when taller than the window, and a submenu opens left without room.
import { expect, test } from "bun:test";
import { place, type Rect } from "../../src/web/packages/context/place.ts";

const view = { width: 1000, height: 800 };
const size = { width: 200, height: 300 };
const at = (x: number, y: number): Rect => ({ left: x, right: x, top: y, bottom: y });

test("near the top-left corner it opens right of and below the pointer", () => {
  expect(place(at(10, 20), size, view)).toEqual({ left: 10, top: 20, maxHeight: 784 });
});

test("near the right edge it flips left", () => {
  expect(place(at(900, 20), size, view).left).toBe(700);
});

test("near the bottom edge it flips up", () => {
  expect(place(at(10, 700), size, view).top).toBe(400);
});

test("near the bottom-right corner it flips both ways, keeping 8 px from the edge", () => {
  const placed = place(at(995, 795), size, view);
  expect([placed.left, placed.top]).toEqual([792, 492]);
});

test("exactly 8 px from the edge still fits", () => {
  expect(place(at(792, 20), size, view).left).toBe(792);
  expect(place(at(793, 20), size, view).left).toBe(593);
});

test("taller than the window it is clamped to the window and scrolls", () => {
  const placed = place(at(10, 400), { width: 200, height: 2000 }, view);
  expect(placed).toEqual({ left: 10, top: 8, maxHeight: 784 });
});

test("in a window narrower than the menu it keeps its left edge on screen", () => {
  expect(place(at(100, 20), size, { width: 150, height: 800 }).left).toBe(8);
});

test("a submenu opens right of its item, or left of it with no room", () => {
  const item = { left: 300, right: 480, top: 100, bottom: 124 };
  expect(place(item, size, view)).toEqual({ left: 480, top: 100, maxHeight: 784 });
  const nearEdge = { left: 700, right: 880, top: 600, bottom: 624 };
  expect(place(nearEdge, size, view)).toEqual({ left: 500, top: 324, maxHeight: 784 });
});
