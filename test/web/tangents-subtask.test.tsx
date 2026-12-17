// A subtask topic in the panel: its progress, its asks, its report, Send
// result and Open.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { closePanel, showPanel } from "../../src/web/packages/tangents/state.ts";
import { createStore, OPEN_THREAD } from "../../src/web/store.ts";
import { answerWith, browserOn, clickIn, event, feed, mainChat, mount, panelOf as panelElement, requests, topicAnswered, topicStarted } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

const posts = () => requests.filter((each) => each.body);

function working() {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "s1", "subtask", "write haiku.txt");
  feed(store, [
    event("s1", "execution.started", { executionId: "xs" }),
    event("s1", "tool.started", { executionId: "xs", callId: "k1", name: "run_command", input: {}, title: "ls", kind: "execute" }),
  ]);
  showPanel("t1", { topic: "s1" });
  return store;
}

test("a working subtask shows its progress, and Stop stops only it", async () => {
  const { page, done } = await mount(working());
  expect(panelElement(page).textContent).toContain("Subtask");
  expect(panelElement(page).textContent).toContain("Working… step 1 · ran 1 command");
  await clickIn(panelElement(page), "Stop");
  expect(posts()).toEqual([{ url: "/api/threads/s1/stop", body: {} }]);
  await done();
});

test("an ask of the subtask shows inline and is answered on the subtask's thread", async () => {
  const store = working();
  const ask = { executionId: "xs", callId: "k1", askId: "a1", tool: "run_command", reason: "it runs", summary: "ls", asks: [] };
  feed(store, [event("s1", "perm.asked", ask)]);
  const { page, done } = await mount(store);
  expect(panelElement(page).textContent).toContain("run_command needs your approval");
  await clickIn(panelElement(page), "Allow for this command");
  expect(posts()).toEqual([{ url: "/api/threads/s1/permissions/a1", body: { decision: "allow_once" } }]);
  await done();
});

test("a finished subtask shows its report; Send result sends it once, and Open opens the branch", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "s1", "subtask", "write haiku.txt");
  topicAnswered(store, "s1", "Wrote haiku.txt");
  store.apply({ type: "synced", cursor: 0 });
  showPanel("t1", { topic: "s1" });
  answerWith((url) => (url.endsWith("/send-result") ? Response.json({ message: "m1" }) : undefined));
  const { page, done } = await mount(store);
  expect(panelElement(page).textContent).toContain("Wrote haiku.txt");
  await clickIn(panelElement(page), "Send result to main");
  expect(posts()).toEqual([{ url: "/api/threads/s1/send-result", body: {} }]);

  const from = { thread: "s1", call: "result-x-s1" };
  await act(async () => feed(store, [event("t1", "peer.pending", { message: "m1", kind: "send", from, sender: {}, text: "x", origin: "x", originThread: "s1", hops: 0 })]));
  expect(panelElement(page).textContent).toContain("Result sent");
  const opened: any[] = [];
  window.addEventListener(OPEN_THREAD, (e) => opened.push((e as CustomEvent).detail));
  await clickIn(panelElement(page), "Open");
  expect(opened).toEqual([{ from: "t1", thread: "s1", beside: false }]);
  await done();
});

test("a refused Send result says why in the owner's words", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "s1", "subtask", "task");
  topicAnswered(store, "s1", "done");
  showPanel("t1", { topic: "s1" });
  answerWith(() => new Response("Already sent", { status: 409 }));
  const { page, done } = await mount(store);
  await clickIn(panelElement(page), "Send result to main");
  expect(panelElement(page).textContent).toContain("Already sent");
  await done();
});
