// A /btw about part of a message in the panel: the quote above the input
// until it is asked, and the question that asked it.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { closePanel, panelOf, showPanel } from "../../src/web/packages/tangents/state.ts";
import { createStore } from "../../src/web/store.ts";
import { answerWith, browserOn, event, feed, mainChat, mount, panelOf as panelIn, propsOf, requests, topicAnswered, topicStarted, typeAndEnter } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

const quote = { event: "a1", text: "a fine name", offset: 7 };
const posts = () => requests.filter((each) => each.body);

test("the quote shows above the input, and the next question asks about it as a new topic", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  answerWith(() => Response.json({ thread: "b9" }));
  showPanel("t1", { topic: "b1", quote, focus: true });
  const { page, done } = await mount(store);
  expect(panelIn(page).textContent).toContain("a fine name");
  expect((document as any).activeElement.attributes["aria-label"]).toBe("Ask about this part");
  await typeAndEnter(page, "Ask about this part", "is it?");
  expect(posts()).toEqual([{ url: "/api/threads/t1/btw", body: { text: "is it?", clientId: expect.any(String), quote } }]);
  expect(panelOf("t1")).toMatchObject({ topic: "b9", quote: undefined });
  await done();
});

test("× drops the quote, and the input asks a follow-up again", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  showPanel("t1", { topic: "b1", quote });
  const { page, done } = await mount(store);
  await act(async () => propsOf(page, (node: any) => node.attributes?.["aria-label"] === "Don't quote this").onClick());
  expect(panelOf("t1").quote).toBeUndefined();
  await typeAndEnter(page, "Ask a follow-up", "and?");
  expect(posts().map((each) => each.url)).toEqual(["/api/threads/b1/messages"]);
  await done();
});

test("closing the panel drops the quote", () => {
  showPanel("t1", { quote });
  showPanel("t1", { focus: true });
  expect(panelOf("t1").quote).toEqual(quote);
  closePanel("t1");
  expect(panelOf("t1").quote).toBeUndefined();
});

// b1 asked about part of the question q1, as the route stores it.
function quotedTopic(store: ReturnType<typeof createStore>) {
  const branch = { chat: "t1", from: "t1", after: "a1", through: "e5", how: "btw", clientId: "c-b1" };
  const asked = { event: "q1", text: "Pick a pet", offset: 0 };
  feed(store, [
    event("b1", "thread.created", { title: "New thread", model: "m", effort: "medium", system: "s", branch, kind: "btw" }),
    event("b1", "thread.renamed", { title: "which pet?", auto: true }),
    event("b1", "msg.user", { text: "About this part:\n> Pick a pet\n\nwhich pet?", clientId: "u-b1", quote: asked }, "qb1"),
  ]);
  topicAnswered(store, "b1", "Any");
}

test("a quoted question's chip names the quote and sits under the quoted message", async () => {
  const store = createStore();
  mainChat(store);
  quotedTopic(store);
  const { page, done } = await mount(store);
  const label = "↳ By the way on “Pick a pet”: which pet? · answered";
  expect(page.textContent).toContain(label);
  // Under q1, the owner's message, before a1's reply.
  const text = page.textContent as string;
  expect(text.indexOf(label)).toBeLessThan(text.indexOf("Rex is a fine name"));
  await done();
});

test("in the panel the quote shows apart from the question it was asked with", async () => {
  const store = createStore();
  mainChat(store);
  quotedTopic(store);
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  const panel = panelIn(page).textContent as string;
  expect(panel).toContain("Pick a petwhich pet?");
  expect(panel).not.toContain("About this part");
  await done();
});

// The route redacts a quoting question along with the quoted message, by an
// event.redacted of its own (redact in src/store/redact.ts).
test("once its quoted message is redacted, a chip and its panel show no quote", async () => {
  const store = createStore();
  mainChat(store);
  quotedTopic(store);
  feed(store, [event("b1", "event.redacted", { target: "qb1", reason: "leak" })]);
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  expect(page.textContent).toContain("↳ By the way: [redacted] · answered");
  expect(panelIn(page).textContent).not.toContain("Pick a pet");
  await done();
});
