import { expect, test } from "bun:test";
import { rowsOf, switchPoints, treeOf } from "../../src/branches/tree.ts";
import type { ThreadSummary } from "../../src/types.ts";

const thread = (id: string, extra: Partial<ThreadSummary> = {}): ThreadSummary => ({ id, title: id, model: "m", updatedAt: "1", running: false, ...extra });
const branch = (id: string, from: string, extra: Partial<ThreadSummary> = {}) => thread(id, { chat: "a", branchFrom: from, branchAfter: null, ...extra });

test("the tree has each branch under its parent, oldest first, and leaves side questions out", () => {
  const threads = [branch("d", "b"), branch("c", "a"), branch("b", "a"), branch("e", "a", { kind: "btw" }), thread("a"), thread("z")];
  const root = treeOf(threads, "a")!;
  expect(root.children.map((node) => node.thread.id)).toEqual(["b", "c"]);
  expect(root.children[0]!.children.map((node) => node.thread.id)).toEqual(["d"]);
  expect(treeOf(threads, "missing")).toBeUndefined();
});

test("the rows list each branch under its parent and hide what is folded", () => {
  const root = treeOf([thread("a"), branch("b", "a"), branch("c", "b"), branch("d", "a")], "a")!;
  expect(rowsOf(root, new Set()).map((row) => [row.thread.id, row.depth])).toEqual([["a", 0], ["b", 1], ["c", 2], ["d", 1]]);
  expect(rowsOf(root, new Set(["b"])).map((row) => row.thread.id)).toEqual(["a", "b", "d"]);
});

const candidate = (id: string, order: string[], updatedAt = "1") => ({ id, updatedAt, order });

test("histories part where the next item differs, the original's group first and the rest oldest first", () => {
  const points = switchPoints([
    candidate("a", ["q1", "r1", "q2"]),
    candidate("c", ["q1", "r1", "q3"], "5"),
    candidate("b", ["q1", "r1", "q3"], "9"),
    candidate("d", ["q1", "r1"]),
  ]);
  expect([...points.keys()]).toEqual(["r1"]);
  const groups = points.get("r1")!;
  expect(groups.map((group) => group.next)).toEqual(["q2", "q3", null]);
  expect(groups[1]!.threads.map((each) => each.id)).toEqual(["b", "c"]);
});

test("an edit of the first message parts at the start, and one thread alone has no points", () => {
  expect([...switchPoints([candidate("a", ["q1"]), candidate("b", ["q9"])]).keys()]).toEqual([null]);
  expect(switchPoints([candidate("a", ["q1", "r1"])]).size).toBe(0);
});
