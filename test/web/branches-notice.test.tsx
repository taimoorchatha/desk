// "Move back" on a move that a branch inherited moves the branch, not the chat it forked from.
import { expect, test } from "bun:test";
import { createStore } from "../../src/web/store.ts";
import { browserOn, click, created, event, feed, mount, requests } from "./branches-kit.tsx";

browserOn("#t-t2");

test("Move back in a branch's tab posts the branch's own thread", async () => {
  const store = createStore();
  const fork = { chat: "t1", from: "t1", after: "a1", through: "w1", how: "after" };
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const reply = { executionId: "x1", model: "m", content: [{ type: "text", text: "Done", citations: null }], stopReason: "end_turn", usage };
  feed(store, [
    event("t1", "thread.created", { ...created, workspace: "/ws-a" }),
    event("t1", "msg.user", { text: "Work", clientId: "c1" }, "q1"),
    event("t1", "execution.started", { executionId: "x1" }),
    event("t1", "msg.assistant", reply, "a1"),
    event("t1", "thread.workspace_changed", { workspace: "/ws-b", previous: "/ws-a", by: "owner" }, "w1"),
    event("t2", "thread.created", { ...created, workspace: "/ws-b", branch: fork }),
    event("t2", "msg.user", { text: "Shorter", clientId: "c2" }, "q2"),
  ]);
  const { page, done } = await mount(store);
  await click(page, "Move back");
  expect(requests.map((each) => each.url)).toContain("/api/threads/t2/workspace");
  expect(requests.map((each) => each.url)).not.toContain("/api/threads/t1/workspace");
  await done();
});
