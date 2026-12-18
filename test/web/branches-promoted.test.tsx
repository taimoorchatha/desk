// Review of TE-5: a branch carried on from a side question ("Continue as a
// branch") inherits the question and its answer. The server lets that branch
// fork at them, so the timeline must still offer the branch actions there.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import { browserOn, created, event, feed } from "./branches-kit.tsx";

browserOn("#t-p1");

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const reply = (executionId: string, text: string) => ({ executionId, model: "m", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage });

test("a branch continued from a side question keeps the branch actions on what it inherited", () => {
  const store = createStore();
  const btw = { chat: "t1", from: "t1", after: "a1", through: "x1e", how: "btw" };
  const promoted = { chat: "t1", from: "b1", after: "ba", through: "bxe", how: "promote" };
  feed(store, [
    event("t1", "thread.created", created, "c1"),
    event("t1", "msg.user", { text: "Pick a pet name", clientId: "u1" }, "q1"),
    event("t1", "execution.started", { executionId: "x1" }, "x1s"),
    event("t1", "msg.assistant", reply("x1", "Rex"), "a1"),
    event("t1", "execution.ended", { executionId: "x1", outcome: "done" }, "x1e"),
    event("b1", "thread.created", { ...created, kind: "btw", branch: btw }, "bc"),
    event("b1", "msg.user", { text: "Which pet is easiest?", clientId: "ub" }, "bq"),
    event("b1", "execution.started", { executionId: "bx" }, "bxs"),
    event("b1", "msg.assistant", reply("bx", "A goldfish"), "ba"),
    event("b1", "execution.ended", { executionId: "bx", outcome: "done" }, "bxe"),
    event("p1", "thread.created", { ...created, branch: promoted }, "pc"),
    event("p1", "msg.user", { text: "Tell me more", clientId: "up" }, "pq"),
    event("p1", "execution.started", { executionId: "px" }, "pxs"),
    event("p1", "msg.assistant", reply("px", "They are easy"), "pa"),
    event("p1", "execution.ended", { executionId: "px", outcome: "done" }, "pxe"),
  ]);
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("Which pet is easiest?");
  const count = (text: string) => html.split(text).length - 1;
  // q1 and bq and pq are the owner's messages in p1's view; a1, ba and pa are replies.
  expect(count("Edit in new branch")).toBe(3);
  expect(count("Branch from here")).toBe(3);
});
