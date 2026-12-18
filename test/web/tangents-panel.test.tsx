// The tangent panel: a topic's question and answer, and how it is going.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { closePanel, showPanel } from "../../src/web/packages/tangents/state.ts";
import { createStore } from "../../src/web/store.ts";
import { browserOn, event, feed, mainChat, mount, panelOf, topicAnswered, topicStarted } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

test("an answered topic shows who asked, the answer, what it cost and what it saw", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "what does seen hold?");
  topicAnswered(store, "b1", "A content hash per file");
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  const text = page.textContent as string;
  expect(text).toContain("By the way");
  expect(text).toContain("Sees this chat up to");
  expect(text).toContain("no tools · not added to it");
  expect(text).toContain("what does seen hold?");
  expect(text).toContain("A content hash per file");
  expect(text).toContain("300 new · 52.1k cached · 180 out");
  await done();
});

test("while it answers the panel thinks, then streams the live text", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  feed(store, [event("b1", "execution.started", { executionId: "xb" })]);
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  expect(page.textContent).toMatch(/Thinking… \d+s/);
  await act(async () => store.apply({ type: "live.text", thread: "b1", executionId: "xb", delta: "Because" }));
  expect(page.textContent).not.toContain("Thinking");
  expect(page.textContent).toContain("Because");
  await done();
});

test("a stopped or failed answer says so in plain words", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "one");
  topicAnswered(store, "b1", "", "stopped");
  topicStarted(store, "b2", "btw", "two");
  feed(store, [event("b2", "execution.started", { executionId: "x2" }), event("b2", "execution.ended", { executionId: "x2", outcome: "failed", error: "rate limited" })]);
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  expect(page.textContent).toContain("Stopped");
  await act(async () => showPanel("t1", { topic: "b2" }));
  expect(page.textContent).toContain("The answer failed: rate limited");
  await done();
});

// UAT run TE (G229): the spec lets a side question be redacted like any
// message, but the panel showed it with no way to do so.
test("the panel's question can be redacted, and offers no branch actions", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "what is the key sk-test-1?");
  topicAnswered(store, "b1", "No idea");
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  const side = panelOf(page).textContent as string;
  expect(side).toContain("Redact");
  expect(side).not.toContain("Edit in new branch");
  expect(side).not.toContain("Retry in new branch");
  await done();
});
