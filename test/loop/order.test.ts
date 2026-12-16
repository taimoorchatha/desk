import { expect, test } from "bun:test";
import { compareEvents, isBefore, threadOrder } from "../../src/loop/order.ts";
import type { DeskEvent } from "../../src/types.ts";

function event(epoch: number, at: string, origin: string, originSeq: number): DeskEvent {
  return { id: `${origin}#${originSeq}`, origin, originSeq, thread: "t1", type: "x", v: 1, at, epoch, data: null };
}

const EARLY = "0000000001000-000000";
const LATE = "0000000002000-000000";

test("a later epoch comes after, whatever the clock says", () => {
  const oldHome = event(0, LATE, "node-a", 9);
  const newHome = event(1, EARLY, "node-b", 1);

  expect(isBefore(oldHome, newHome)).toBe(true);
});

test("in one epoch the clock comes before the origin", () => {
  const first = event(0, EARLY, "node-z", 500);
  const second = event(0, LATE, "node-a", 1);

  expect(compareEvents(first, second)).toBeLessThan(0);
});

test("a tie on the clock goes by origin, then by sequence", () => {
  const a2 = event(0, EARLY, "node-a", 2);
  const a3 = event(0, EARLY, "node-a", 3);
  const b1 = event(0, EARLY, "node-b", 1);

  expect(isBefore(a3, b1)).toBe(true);
  expect(isBefore(a2, a3)).toBe(true);
  expect(isBefore(a2, a2)).toBe(false);
});

test("threadOrder returns the same array when it's in order, and a sorted copy when it isn't", () => {
  const first = event(0, EARLY, "node-a", 1);
  const second = event(0, LATE, "node-b", 1);
  const third = event(1, EARLY, "node-a", 2);
  const inOrder = [first, second, third];
  const arrived = [third, first, second];

  expect(threadOrder(inOrder)).toBe(inOrder);
  expect(threadOrder(arrived)).toEqual(inOrder);
  expect(arrived).toEqual([third, first, second]);
});
