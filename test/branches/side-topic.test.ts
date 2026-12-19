// Where /btw and /subtask fork when the chat has been compacted: the side
// question inherits the compaction (compaction.md, decision 10).
import { expect, test } from "bun:test";
import { branchView, lastCompleteItem, sideTopicPoint } from "../../src/branches/view.ts";
import { activeCompaction } from "../../src/loop/compacted.ts";
import { conversationOrder } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";

const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
const text = (words: string) => [{ type: "text", text: words, citations: null }];

function chat() {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const add = (thread: string, type: string, data: unknown) => appendEvent(db, "node-a", clock, { thread, type, data });
  add("t1", "thread.created", { title: "T", model: "m", effort: "high", system: "s" });
  const summarise = (through: string, by: "owner" | "auto") =>
    add("t1", "context.compacted", { how: "desk", by, through, model: "m", content: text("<summary>S</summary>"), stopReason: "end_turn", usage, tokens: { before: 9, after: 3 } });

  // startTopic's steps: the fork point, then the branch the new thread reads.
  function sideQuestionSees() {
    const parent = branchView((thread) => threadEvents(db, thread), "t1");
    const point = sideTopicPoint(parent, lastCompleteItem(parent)!);
    if ("refused" in point) throw new Error(point.refused);
    add("btw1", "thread.created", { title: "T", model: "m", effort: "high", system: "s", kind: "btw", branch: { from: "t1", chat: "t1", ...point, how: "btw", clientId: "q" } });
    const view = branchView((thread) => threadEvents(db, thread), "btw1");
    return activeCompaction(view, conversationOrder(view))?.id;
  }
  return { add, summarise, sideQuestionSees };
}

test("a side question asked right after /compact on an idle chat starts from the summary", () => {
  const { add, summarise, sideQuestionSees } = chat();
  const message = add("t1", "msg.user", { text: "a", clientId: "a" });
  add("t1", "msg.assistant", { executionId: "e", model: "m", content: text("re a"), stopReason: "end_turn", usage });
  const compacted = summarise(message.id, "owner");
  expect(sideQuestionSees()).toBe(compacted.id);
});

test("a side question asked while the step after an automatic compaction streams starts from the summary", () => {
  const { add, summarise, sideQuestionSees } = chat();
  const message = add("t1", "msg.user", { text: "go", clientId: "go" });
  add("t1", "msg.assistant", { executionId: "e", model: "m", content: [...text("on it"), { type: "tool_use", id: "c1", name: "look", input: {} }], stopReason: "tool_use", usage });
  add("t1", "tool.started", { executionId: "e", callId: "c1", name: "look", input: {}, title: "look", kind: "other" });
  add("t1", "tool.ended", { executionId: "e", callId: "c1", status: "ok", output: "big", ms: 1 });
  const compacted = summarise(message.id, "auto");
  expect(sideQuestionSees()).toBe(compacted.id);
});
