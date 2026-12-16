import { expect, test } from "bun:test";
import { EMPTY_LAYOUT, openBeside, openThread } from "../../src/web/packages/panes/layout.ts";
import { parseLayout } from "../../src/web/packages/panes/saved.ts";

test("a saved layout reads back as it was", () => {
  const layout = openBeside(openThread(openThread(EMPTY_LAYOUT, "a"), "b"), "c");
  expect(parseLayout(JSON.stringify(layout))).toEqual(layout);
});

test("anything that isn't a valid tree reads as an empty layout", () => {
  const leaf = { type: "leaf", id: "p", tabs: [{ kind: "chat", thread: "a" }], active: 0 };
  expect(parseLayout(null)).toEqual(EMPTY_LAYOUT);
  expect(parseLayout("{not json")).toEqual(EMPTY_LAYOUT);
  expect(parseLayout(JSON.stringify({ root: { ...leaf, tabs: [] } }))).toEqual(EMPTY_LAYOUT);
  expect(parseLayout(JSON.stringify({ root: { ...leaf, active: 3 } }))).toEqual(EMPTY_LAYOUT);
  expect(parseLayout(JSON.stringify({ root: { type: "split", id: "s", direction: "row", ratio: 0.5, first: leaf } }))).toEqual(EMPTY_LAYOUT);
});

test("a saved main or focused pane that's gone falls back to the first pane", () => {
  const leaf = { type: "leaf", id: "p", tabs: [{ kind: "chat", thread: "a" }], active: 0 };
  expect(parseLayout(JSON.stringify({ root: leaf, main: "old", focused: "p" }))).toEqual({ root: leaf as never, main: "p", focused: "p" });
});
