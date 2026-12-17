// What the panel's buttons and Esc do to a side question.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { PANEL_ACTION } from "../../src/web/packages/tangents/keys.ts";
import { closePanel, panelOf, showPanel } from "../../src/web/packages/tangents/state.ts";
import { OPEN_THREAD } from "../../src/web/store.ts";
import { createStore } from "../../src/web/store.ts";
import { answerWith, browserOn, clickIn, event, feed, mainChat, mount, panelOf as panelElement, propsOf, requests, topicAnswered, topicStarted } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

const aside = (node: any) => node.tagName === "aside";
const posted = () => requests.filter((each) => each.body).map((each) => each.url);
const escape = () => {
  const e = { key: "Escape", defaultPrevented: false, currentTarget: { closest: () => null }, preventDefault() { e.defaultPrevented = true; } };
  return e;
};

function answering() {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  feed(store, [event("b1", "execution.started", { executionId: "xb" })]);
  showPanel("t1", { topic: "b1" });
  return store;
}

test("Stop and Esc stop the answering topic and never the chat", async () => {
  const { page, done } = await mount(answering());
  await clickIn(panelElement(page), "Stop");
  const e = escape();
  await act(async () => propsOf(page, aside).onKeyDown(e));
  expect(posted()).toEqual(["/api/threads/b1/stop", "/api/threads/b1/stop"]);
  expect(e.defaultPrevented).toBe(true);
  expect(panelOf("t1").open).toBe(true);
  await done();
});

test("Esc on an idle topic closes the panel", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  topicAnswered(store, "b1", "Because");
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  await act(async () => propsOf(page, aside).onKeyDown(escape()));
  expect(panelOf("t1").open).toBe(false);
  expect(posted()).toEqual([]);
  await done();
});

test("Retry sends the last question again after a stop", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  topicAnswered(store, "b1", "", "stopped");
  showPanel("t1", { topic: "b1" });
  const { page, done } = await mount(store);
  await clickIn(panelElement(page), "Retry");
  expect(requests.filter((each) => each.body)).toEqual([{ url: "/api/threads/b1/messages", body: { text: "why?", clientId: expect.any(String), delivery: "steer" } }]);
  await done();
});

test("an answered topic copies its answer, runs as a subtask with the box's words, or continues as a branch", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  topicAnswered(store, "b1", "**Because**");
  showPanel("t1", { topic: "b1" });
  answerWith(() => Response.json({ thread: "t5" }));
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => void copied.push(text) }, configurable: true });
  const { page, done } = await mount(store);
  const opened: any[] = [];
  const listen = (e: Event) => opened.push((e as CustomEvent).detail);
  window.addEventListener(OPEN_THREAD, listen);
  await clickIn(panelElement(page), "Copy");
  expect(copied).toEqual(["**Because**"]);
  const box = (node: any) => node.tagName === "textarea" && node.attributes["aria-label"] === "Ask a follow-up";
  await act(async () => propsOf(page, box).onChange({ target: { value: "now do it" } }));
  await clickIn(panelElement(page), "Run as a subtask");
  await clickIn(panelElement(page), "Continue as a branch");
  const promotes = requests.filter((each) => each.url.endsWith("/promote")).map((each) => each.body);
  expect(promotes[0]).toMatchObject({ text: "now do it", subtask: true });
  expect(promotes[1]).not.toHaveProperty("text");
  expect(panelOf("t1").topic).toBe("t5");
  expect(opened).toEqual([{ from: "t1", thread: "t5", beside: false }]);
  window.removeEventListener(OPEN_THREAD, listen);
  await done();
});

test("Discard stops an answering topic, then archives it", async () => {
  const { page, done } = await mount(answering());
  await clickIn(panelElement(page), "Discard");
  expect(posted()).toEqual(["/api/threads/b1/stop", "/api/threads/b1/archive"]);
  expect(requests.at(-1)!.body).toEqual({ archived: true });
  await done();
});

const answeredBtw = () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  topicAnswered(store, "b1", "Because");
  showPanel("t1", { topic: "b1" });
  return store;
};
const promotes = () => requests.filter((each) => each.url.endsWith("/promote")).map((each) => each.body);
const runAsSubtask = (page: any) => propsOf(panelElement(page), (node: any) => node.tagName === "button" && node.textContent === "Run as a subtask").onClick({});

test("two quick presses of Run as a subtask start one subtask", async () => {
  answerWith(() => Response.json({ thread: "t5" }));
  const { page, done } = await mount(answeredBtw());
  await act(async () => {
    void runAsSubtask(page);
    void runAsSubtask(page);
  });
  expect(promotes()).toHaveLength(1);
  await done();
});

test("pressing again after a failed promote reuses its clientId", async () => {
  let calls = 0;
  answerWith((url) => (url.endsWith("/promote") && calls++ === 0 ? new Response("down", { status: 500 }) : Response.json({ thread: "t5" })));
  const { page, done } = await mount(answeredBtw());
  await act(async () => runAsSubtask(page));
  await act(async () => runAsSubtask(page));
  const [first, second] = promotes();
  expect(first.clientId).toBe(second.clientId);
  await done();
});

// Where the caret is, as a browser has it: a removed control leaves it on the body.
const isInside = (node: any, root: any): boolean => node != null && (node === root || isInside(node.parentNode, root));

async function pressDelete() {
  const detail = { thread: "t1", action: "discard" };
  await act(async () => void window.dispatchEvent(new CustomEvent(PANEL_ACTION, { detail })));
}

test("after Esc keeps the topic, focus stays in the panel, so the next Esc closes it and never stops the chat", async () => {
  const { page, done } = await mount(answeredBtw());
  await pressDelete();
  const dialog = propsOf(page, (node: any) => node.attributes?.role === "alertdialog");
  await act(async () => dialog.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} }));
  expect(isInside((document as any).activeElement, panelElement(page))).toBe(true);
  await act(async () => propsOf(page, aside).onKeyDown(escape()));
  expect(panelOf("t1").open).toBe(false);
  expect(posted()).toEqual([]);
  await done();
});

test("after Stop, focus stays in the panel", async () => {
  const { page, done } = await mount(answering());
  await act(async () => propsOf(page, (node: any) => node.tagName === "button" && node.textContent === "Stop").onClick({}));
  expect(isInside((document as any).activeElement, panelElement(page))).toBe(true);
  await done();
});
