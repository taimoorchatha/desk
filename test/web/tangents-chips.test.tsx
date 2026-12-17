// A topic's one muted line in the timeline, at the item it forked after.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { closePanel, panelOf } from "../../src/web/packages/tangents/state.ts";
import { createStore, OPEN_THREAD } from "../../src/web/store.ts";
import { browserOn, clickIn, created, event, feed, mainChat, mount, propsOf, reply, topicAnswered, topicStarted } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

test("after a reload the chips are back and the panel is closed", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "what does seen hold?");
  topicAnswered(store, "b1", "A hash");
  topicStarted(store, "b2", "btw", "and more?");
  const { page, done } = await mount(store);
  expect(page.textContent).toContain("↳ By the way: what does seen hold? · answered");
  expect(page.textContent).toContain("↳ By the way: and more? · answering");
  expect(panelOf("t1").open).toBe(false);
  await done();
});

test("a chip opens the panel on its topic and puts the caret in its input", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "first");
  topicStarted(store, "b2", "btw", "second");
  const { page, done } = await mount(store);
  await clickIn(page, "↳ By the way: first · answering");
  expect(panelOf("t1")).toMatchObject({ open: true, topic: "b1" });
  expect((document as any).activeElement.attributes["aria-label"]).toBe("Ask a follow-up");
  await done();
});

test("stopped and failed questions say so, and a discarded one has no chip", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "one");
  topicAnswered(store, "b1", "", "stopped");
  topicStarted(store, "b2", "btw", "two");
  topicAnswered(store, "b2", "", "failed");
  topicStarted(store, "b3", "btw", "three");
  feed(store, [event("b3", "thread.archived", { archived: true })]);
  const { page, done } = await mount(store);
  expect(page.textContent).toContain("one · stopped");
  expect(page.textContent).toContain("two · failed");
  expect(page.textContent).not.toContain("three");
  await done();
});

test("a question continued as a branch points at the branch", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  feed(store, [
    event("b1", "thread.archived", { archived: true }),
    event("t7", "thread.created", { ...created, title: "going on", branch: { chat: "t1", from: "b1", after: "x", through: "x", how: "promote" } }),
  ]);
  const { page, done } = await mount(store);
  expect(page.textContent).toContain('↳ By the way: why? · continued as branch "going on"');
  const opened: any[] = [];
  window.addEventListener(OPEN_THREAD, (e) => opened.push((e as CustomEvent).detail));
  await clickIn(page, '↳ By the way: why? · continued as branch "going on"');
  expect(opened).toEqual([{ from: "t1", thread: "t7", beside: false }]);
  await done();
});

test("a subtask's chip goes from working to done to result sent", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "s1", "subtask", "write haiku.txt");
  feed(store, [event("s1", "execution.started", { executionId: "xs" })]);
  // After the first sync the store tells the page of each change.
  store.apply({ type: "synced", cursor: 0 });
  const { page, done } = await mount(store);
  expect(page.textContent).toContain("↳ Subtask: write haiku.txt · working");
  // The result that goes back is the last reply's, so the subtask has to have one.
  const finished = [event("s1", "msg.assistant", reply("xs", "Wrote it")), event("s1", "execution.ended", { executionId: "xs", outcome: "done" })];
  await act(async () => feed(store, finished));
  expect(page.textContent).toContain("↳ Subtask: write haiku.txt · done");
  const from = { thread: "s1", call: "result-xs" };
  await act(async () => feed(store, [event("t1", "peer.pending", { message: "m1", kind: "send", from, sender: {}, text: "x", origin: "xs", originThread: "s1", hops: 0 })]));
  expect(page.textContent).toContain("· result sent");
  await done();
});
