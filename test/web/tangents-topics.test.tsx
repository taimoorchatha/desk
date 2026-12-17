// Stepping through a chat's topics, and bringing a discarded one back.
import { afterEach, expect, test } from "bun:test";
import { closePanel, panelOf, showPanel } from "../../src/web/packages/tangents/state.ts";
import { createStore } from "../../src/web/store.ts";
import { browserOn, clickIn, event, feed, mainChat, mount, panelOf as panelElement, requests, topicAnswered, topicStarted } from "./tangents-kit.tsx";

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
