import { expect, test } from "bun:test";
import { branchLabel, originOf } from "../../src/web/branch-labels.ts";
import { created, event, feed, forked } from "./branches-kit.tsx";

const from = { chat: "t1", from: "t1", after: "q1", through: "q1" };

test("a branch is told apart by how it started until a message names it", () => {
  const store = forked();
  feed(store, [
    event("t3", "thread.created", { ...created, branch: { ...from, how: "after" } }),
    event("t4", "thread.created", { ...created, branch: { ...from, after: null, how: "edit" } }),
    event("t5", "thread.created", { ...created, branch: { ...from, after: "a1", how: "after" } }),
  ]);
  expect(branchLabel(store, "t2")).toBe("dog names");
  expect(branchLabel(store, "t3")).toBe('Retry: Pick a pet name');
  expect(branchLabel(store, "t4")).toBe("Edited: (not sent)");
  expect(branchLabel(store, "t5")).toBe("New branch");
});

test("where a branch forked is read from the message it quotes, so a redaction blanks it", () => {
  const store = forked();
  expect(originOf(store, "t2")).toBe('from desk\'s reply "Rex is a fine name"');
  feed(store, [event("t3", "thread.created", { ...created, branch: { ...from, how: "after" } })]);
  expect(originOf(store, "t3")).toBe('from your message "Pick a pet name"');
  feed(store, [event("t1", "event.redacted", { target: "q1", reason: "" })]);
  expect(originOf(store, "t3")).toBe('from your message "[redacted]"');
});
