// An inherited checkpoint's rewind goes by the branch's own thread, whose view holds it.
import { expect, test } from "bun:test";
import { createStore } from "../../src/web/store.ts";
import { answerWith, browserOn, click, created, event, feed, mount, requests } from "./branches-kit.tsx";

browserOn("#t-b1");

test("rewinding to a step inherited from main asks and rewinds by the branch's thread", async () => {
  const call = { type: "tool_use", id: "call1", name: "write_file", input: {} };
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const store = createStore();
  feed(store, [
    event("t1", "thread.created", created),
    event("t1", "msg.user", { text: "write it", clientId: "c1" }, "q1"),
    event("t1", "execution.started", { executionId: "x1" }),
    event("t1", "msg.assistant", { executionId: "x1", model: "m", content: [call], stopReason: "tool_use", usage }, "s1"),
    event("t1", "tool.started", { executionId: "x1", callId: "call1", name: "write_file", input: {}, title: "write", kind: "edit" }),
    event("t1", "checkpoint.created", { executionId: "x1", step: 1, commit: "abc" }, "cp1"),
    event("t1", "tool.ended", { executionId: "x1", callId: "call1", status: "completed", output: "ok", ms: 1 }),
    event("t1", "execution.ended", { executionId: "x1", outcome: "done" }, "end1"),
    event("b1", "thread.created", { ...created, branch: { chat: "t1", from: "t1", after: "s1", through: "end1", how: "after" } }),
  ]);
  answerWith((url) => (url.endsWith("/changes") ? Response.json({ files: ["a.txt"] }) : undefined));
  const { page, done } = await mount(store);
  await click(page, "Rewind files to before this step");
  await click(page, "Rewind");
  expect(requests).toContainEqual({ url: "/api/threads/b1/checkpoints/cp1/changes" });
  expect(requests).toContainEqual({ url: "/api/threads/b1/rewind", body: { checkpointEventId: "cp1", files: ["a.txt"] } });
  await done();
});
