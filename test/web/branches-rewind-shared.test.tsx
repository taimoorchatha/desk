// A rewind inside a branch changes a folder other threads of the chat share, and says so.
import { expect, test } from "bun:test";
import { createStore } from "../../src/web/store.ts";
import { answerWith, browserOn, click, created, event, feed, mount } from "./branches-kit.tsx";

browserOn("#t-t2");

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const reply = { executionId: "x1", model: "m", content: [{ type: "text", text: "Done", citations: null }], stopReason: "end_turn", usage };

function branchWithCheckpoint() {
  const store = createStore();
  const fork = { chat: "t1", from: "t1", after: "a1", through: "x1e", how: "after" };
  feed(store, [
    event("t1", "thread.created", { ...created, workspace: "/ws" }),
    event("t1", "msg.user", { text: "Write v2", clientId: "c1" }, "q1"),
    event("t1", "execution.started", { executionId: "x1" }),
    event("t1", "msg.assistant", reply, "a1"),
    event("t1", "checkpoint.created", { executionId: "x1", step: 1, commit: "abc", workspace: "/ws" }, "k1"),
    event("t1", "execution.ended", { executionId: "x1", outcome: "done" }, "x1e"),
    event("t2", "thread.created", { ...created, workspace: "/ws", branch: fork }),
    event("t2", "msg.user", { text: "Shorter", clientId: "c2" }, "q2"),
  ]);
  return store;
}

test("the confirm names the threads that share the folder, and says nothing when none does", async () => {
  const sharedWith = [{ id: "t1", title: "New thread" }, { id: "t3", title: "cat names" }];
  answerWith((url) => (url.includes("/changes") ? Response.json({ files: ["notes.txt"], workspace: "/ws", current: true, sharedWith }) : undefined));
  const first = await mount(branchWithCheckpoint());
  await click(first.page, "Rewind files to before this step");
  expect(first.page.textContent).toContain("This folder is shared with main, cat names; their files change too.");
  await first.done();

  answerWith((url) => (url.includes("/changes") ? Response.json({ files: ["notes.txt"], workspace: "/ws", current: true }) : undefined));
  const second = await mount(branchWithCheckpoint());
  await click(second.page, "Rewind files to before this step");
  expect(second.page.textContent).toContain("Rewinding restores these files");
  expect(second.page.textContent).not.toContain("shared");
  await second.done();
});
