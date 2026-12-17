// Alt+, and Alt+. on a branch forked under a reply that used a tool.
import { expect, test } from "bun:test";
import { act } from "react";
import { forkPoint } from "../../src/branches/view.ts";
import { onKeyDown } from "../../src/web/keys.ts";
import { createStore } from "../../src/web/store.ts";
import { browserOn, created, event, feed, mount } from "./branches-kit.tsx";

browserOn("#t-t2");

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const toolReply = { executionId: "x1", model: "m", content: [{ type: "text", text: "Reading", citations: null }, { type: "tool_use", id: "call1", name: "read_file", input: { path: "a" } }], stopReason: "tool_use", usage };
const finalReply = { executionId: "x1", model: "m", content: [{ type: "text", text: "It says hi", citations: null }], stopReason: "end_turn", usage };

// "Branch from here" under r1, which called a tool: the branch's history keeps the tool result too.
function toolChat() {
  const store = createStore();
  feed(store, [
    event("t1", "thread.created", created, "c0"),
    event("t1", "msg.user", { text: "What is in a?", clientId: "c1" }, "q1"),
    event("t1", "execution.started", { executionId: "x1" }, "xs"),
    event("t1", "msg.assistant", toolReply, "r1"),
    event("t1", "tool.started", { executionId: "x1", callId: "call1", name: "read_file", input: { path: "a" } }, "ts"),
    event("t1", "tool.ended", { executionId: "x1", callId: "call1", output: "hi", isError: false }, "te"),
    event("t1", "msg.assistant", finalReply, "r2"),
    event("t1", "execution.ended", { executionId: "x1", outcome: "done" }, "xe"),
  ]);
  const point = forkPoint(store.viewOf("t1"), "r1", "after");
  const branch = { chat: "t1", from: "t1", ...point!, how: "after" };
  feed(store, [event("t2", "thread.created", { ...created, branch }, "b0"), event("t2", "msg.user", { text: "Try another file", clientId: "c2" }, "q2")]);
  return store;
}

async function press(code: string, hash: string): Promise<string> {
  (globalThis as any).location.hash = hash;
  let saved = "";
  (globalThis as any).localStorage = { getItem: () => null, setItem: (_: string, value: string) => (saved = value) };
  const store = toolChat();
  const { done } = await mount(store);
  const alt = { code, metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, isComposing: false, defaultPrevented: false, preventDefault() {}, target: null } as any;
  await act(async () => onKeyDown(alt, store, false));
  await done();
  return saved ? JSON.parse(saved).root.tabs.map((tab: any) => tab.thread).join() : "";
}

test("Alt+, steps from a branch whose fork point is after a tool result, and Alt+. from the original", async () => {
  expect(await press("Comma", "#t-t2")).toBe("t1");
  expect(await press("Period", "#t-t1")).toBe("t2");
});
