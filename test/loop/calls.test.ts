import { expect, test } from "bun:test";
import { createCalls } from "../../src/loop/calls.ts";
import type { AppendInput, StoredEvent } from "../../src/types.ts";

function stored(cursor: number, type: string, data: unknown): StoredEvent {
  return { id: `n#${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at: "", epoch: 0, data, cursor };
}

function setup(events: StoredEvent[]) {
  const written: AppendInput[][] = [];
  const calls = createCalls({ append: (...inputs) => written.push(inputs), eventsOf: () => events, readEnvFiles: () => false, imagesIn: () => 0 });
  return { calls, written };
}

test("endCalls writes each call's result once, whichever writer comes first", () => {
  const { calls, written } = setup([]);
  const ledger = { executionId: "e1", endedCalls: new Set<string>() };
  const result = { executionId: "e1", callId: "c1", status: "completed" as const, output: "done", ms: 1 };

  calls.endCalls("t1", ledger, [result]);
  calls.endCalls("t1", ledger, [{ ...result, output: "late" }]);

  expect(written).toEqual([[{ thread: "t1", type: "tool.ended", data: result }], []]);
  expect([...ledger.endedCalls]).toEqual(["c1"]);
});

test("endOpenCalls aborts this execution's open calls and cancels its open asks together", () => {
  const events = [
    stored(1, "tool.started", { executionId: "e1", callId: "c1" }),
    stored(2, "tool.started", { executionId: "e1", callId: "c2" }),
    stored(3, "tool.started", { executionId: "e0", callId: "c0" }),
    stored(4, "perm.asked", { executionId: "e1", callId: "c2", askId: "a1" }),
    stored(5, "perm.asked", { executionId: "e1", callId: "c1", askId: "a0" }),
    stored(6, "perm.answered", { askId: "a0", decision: "once" }),
  ];
  const { calls, written } = setup(events);
  const ledger = { executionId: "e1", endedCalls: new Set(["c1"]) };

  calls.endOpenCalls("t1", ledger, "stopped");

  const aborted = { executionId: "e1", callId: "c2", status: "aborted", output: "stopped", ms: 0 };
  const cancelled = { thread: "t1", type: "perm.answered", data: { askId: "a1", decision: "cancelled" } };
  expect(written).toEqual([[cancelled, { thread: "t1", type: "tool.ended", data: aborted }]]);
  expect([...ledger.endedCalls]).toEqual(["c1", "c2"]);
});
