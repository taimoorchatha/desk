// /btw and /subtask typed in the composer: they post to their own routes, never
// to the chat's messages, and leave the composer empty with the caret in it.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { closePanel, panelOf } from "../../src/web/packages/tangents/state.ts";
import { createStore } from "../../src/web/store.ts";
import { answerWith, browserOn, mainChat, mount, propsOf, requests, topicStarted, typeAndEnter } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

const message = (node: any) => node.tagName === "textarea" && node.attributes["aria-label"] === "Message";

test("/btw posts the question to the btw route, never to messages, and opens the panel on it", async () => {
  const store = createStore();
  mainChat(store);
  answerWith((url) => (url.endsWith("/btw") ? Response.json({ thread: "b1" }) : undefined));
  const { page, done } = await mount(store);
  await typeAndEnter(page, "Message", "/btw what does seen hold?");
  const posts = requests.filter((each) => each.body);
  expect(posts).toEqual([{ url: "/api/threads/t1/btw", body: { text: "what does seen hold?", clientId: expect.any(String) } }]);
  expect(propsOf(page, message).value).toBe("");
  expect(panelOf("t1")).toMatchObject({ open: true, topic: "b1", focus: false });
  // The owner keeps talking to the chat: the caret never moves into the panel.
  expect((document as any).activeElement.attributes["aria-label"]).toBe("Message");
  await done();
});

test("/subtask posts the task to the subtask route", async () => {
  const store = createStore();
  mainChat(store);
  answerWith(() => Response.json({ thread: "s1" }));
  const { page, done } = await mount(store);
  await typeAndEnter(page, "Message", "/subtask write haiku.txt");
  expect(requests.filter((each) => each.body)).toEqual([{ url: "/api/threads/t1/subtask", body: { text: "write haiku.txt", clientId: expect.any(String) } }]);
  await done();
});

test("a refused /btw keeps the words, and sending them again keeps the same clientId", async () => {
  const store = createStore();
  mainChat(store);
  answerWith(() => new Response("Two side questions are already being answered.", { status: 409 }));
  const { page, done } = await mount(store);
  await typeAndEnter(page, "Message", "/btw again");
  expect(page.textContent).toContain("Two side questions are already being answered.");
  expect(propsOf(page, message).value).toBe("/btw again");
  await typeAndEnter(page, "Message", "/btw again");
  const [first, second] = requests.filter((each) => each.body);
  expect(second!.body.clientId).toBe(first!.body.clientId);
  await done();
});

test("/btw alone says how to ask with no topic, and reopens the newest one otherwise", async () => {
  const store = createStore();
  mainChat(store);
  const { page, done } = await mount(store);
  await typeAndEnter(page, "Message", "/btw");
  expect(page.textContent).toContain("Type /btw and a question to ask on the side.");
  topicStarted(store, "b1", "btw", "first");
  topicStarted(store, "b2", "btw", "second");
  await typeAndEnter(page, "Message", "/btw");
  expect(panelOf("t1")).toMatchObject({ open: true, topic: "b2" });
  expect(requests.filter((each) => each.body)).toEqual([]);
  await done();
});

test("while a slash is typed, the composer names the commands that fit", async () => {
  const store = createStore();
  mainChat(store);
  const { page, done } = await mount(store);
  await act(async () => propsOf(page, message).onChange({ target: { value: "/su" } }));
  expect(page.textContent).toContain("/subtask: Work on the side");
  expect(page.textContent).not.toContain("/btw: Ask on the side");
  await done();
});
