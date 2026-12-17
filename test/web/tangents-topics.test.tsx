// Stepping through a chat's topics, and bringing a discarded one back.
import { afterEach, expect, test } from "bun:test";
import { closePanel, panelOf, showPanel } from "../../src/web/packages/tangents/state.ts";
import { statusOf, topicsOf, usageLine } from "../../src/web/packages/tangents/topics.ts";
import { createStore } from "../../src/web/store.ts";
import { browserOn, clickIn, event, feed, mainChat, mount, panelOf as panelElement, reply, requests, topicAnswered, topicStarted } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

function threeTopics() {
  const store = createStore();
  mainChat(store);
  for (const [id, question] of [["b1", "first"], ["b2", "second"], ["b3", "third"]] as const) {
    topicStarted(store, id, "btw", question);
    topicAnswered(store, id, `answer to ${question}`);
  }
  return store;
}

test("with several topics the header says which one this is and steps through them", async () => {
  const store = threeTopics();
  showPanel("t1", { topic: "b2" });
  const { page, done } = await mount(store);
  expect(panelElement(page).textContent).toContain("2 of 3");
  expect(panelElement(page).textContent).toContain("answer to second");
  await clickIn(panelElement(page), "›");
  expect(panelOf("t1").topic).toBe("b3");
  expect(panelElement(page).textContent).toContain("answer to third");
  await done();
});

test("a lone topic shows no stepper", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "only");
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  expect(panelElement(page).textContent).not.toContain("of 1");
  await done();
});

test("discarded topics are listed, and Restore brings one back", async () => {
  const store = threeTopics();
  feed(store, [event("b2", "thread.archived", { archived: true })]);
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  expect(panelElement(page).textContent).toContain("1 of 2");
  await clickIn(panelElement(page), "Show discarded (1)");
  await clickIn(panelElement(page), "Restore");
  expect(requests.filter((each) => each.body)).toEqual([{ url: "/api/threads/b2/archive", body: { archived: false } }]);
  expect(panelOf("t1").topic).toBe("b2");
  await done();
});

test("a later execution's result still reads as not sent after an earlier one went", () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "s1", "subtask", "write haiku.txt");
  topicAnswered(store, "s1", "First report");
  const from = { thread: "s1", call: "result-x-s1" };
  feed(store, [event("t1", "peer.pending", { message: "m1", kind: "send", from, sender: {}, text: "First report", origin: "x-s1", originThread: "s1", hops: 0 })]);
  const subtask = () => topicsOf(store, "t1").find((each) => each.thread.id === "s1")!;
  expect(statusOf(store, subtask())).toBe("result sent");
  feed(store, [
    event("s1", "execution.started", { executionId: "x2" }),
    event("s1", "msg.assistant", reply("x2", "Second report")),
    event("s1", "execution.ended", { executionId: "x2", outcome: "done" }),
  ]);
  expect(statusOf(store, subtask())).toBe("done");
});

test("the usage line sums every step of the last answer", () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "list the files");
  const step = (text: string, usage: object) => ({ ...reply("xb", text), usage });
  feed(store, [
    event("b1", "execution.started", { executionId: "xb" }),
    event("b1", "msg.assistant", step("", { input: 2000, output: 40, cacheRead: 50000, cacheWrite: 0 })),
    event("b1", "msg.assistant", step("I can't.", { input: 100, output: 20, cacheRead: 52000, cacheWrite: 0 })),
    event("b1", "execution.ended", { executionId: "xb", outcome: "done" }),
  ]);
  expect(usageLine(store.get().events.get("b1")!)).toBe("2.1k new · 102.0k cached · 60 out");
});
