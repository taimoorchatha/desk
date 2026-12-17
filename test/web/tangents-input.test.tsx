// The tangent panel's own input: a follow-up to the topic, or a new question.
import { afterEach, expect, test } from "bun:test";
import { closePanel, panelOf, showPanel } from "../../src/web/packages/tangents/state.ts";
import { createStore } from "../../src/web/store.ts";
import { answerWith, browserOn, event, feed, mainChat, mount, requests, topicStarted, typeAndEnter } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

test("a follow-up goes to the topic's own thread, queued while it answers", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  feed(store, [event("b1", "execution.started", { executionId: "xb" })]);
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  await typeAndEnter(page, "Ask a follow-up", "and then?");
  expect(requests.filter((each) => each.body)).toEqual([{ url: "/api/threads/b1/messages", body: { text: "and then?", clientId: expect.any(String), delivery: "queue" } }]);
  await done();
});

test("with no topic the input asks on the side, and /btw in it starts a new topic", async () => {
  const store = createStore();
  mainChat(store);
  answerWith(() => Response.json({ thread: "b9" }));
  showPanel("t1");
  const { page, done } = await mount(store);
  await typeAndEnter(page, "Ask on the side", "first question");
  await typeAndEnter(page, "Ask on the side", "/btw second");
  const posted = requests.filter((each) => each.body);
  expect(posted.map((each) => [each.url, each.body.text])).toEqual([["/api/threads/t1/btw", "first question"], ["/api/threads/t1/btw", "second"]]);
  await done();
});

test("a request to focus puts the caret in the panel's input, once", async () => {
  const store = createStore();
  mainChat(store);
  showPanel("t1", { focus: true });
  const { done } = await mount(store);
  const active = (document as any).activeElement;
  expect(active.attributes["aria-label"]).toBe("Ask on the side");
  expect(panelOf("t1").focus).toBe(false);
  await done();
});
