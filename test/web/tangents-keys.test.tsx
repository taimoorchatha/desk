// The panel's keys: Alt+/, Shift+arrows between topics, and one letter for
// each button, which never fire while typing.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { onKeyDown } from "../../src/web/keys.ts";
import { closePanel, panelOf, showPanel } from "../../src/web/packages/tangents/state.ts";
import { createStore } from "../../src/web/store.ts";
import { answerWith, browserOn, mainChat, mount, propsOf, requests, topicAnswered, topicStarted } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

const inPanel = { nodeName: "DIV", closest: (selector: string) => (selector === ".tangent-panel" ? {} : null) };
const typingInPanel = (value: string) => ({ nodeName: "TEXTAREA", value, closest: inPanel.closest });
const typingInChat = { nodeName: "TEXTAREA", value: "", closest: () => null };

// Presses a key as the page's one key listener hears it; false when nothing took it.
async function press(store: any, code: string, target: unknown, mods: { shiftKey?: boolean; altKey?: boolean } = {}) {
  const e = { code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, defaultPrevented: false, target, preventDefault() { e.defaultPrevented = true; }, ...mods };
  await act(async () => onKeyDown(e as any, store, false));
  return e.defaultPrevented;
}

const posts = () => requests.filter((each) => each.body);

function twoAnswered() {
  const store = createStore();
  mainChat(store);
  for (const id of ["b1", "b2"]) {
    topicStarted(store, id, "btw", `question ${id}`);
    topicAnswered(store, id, `answer ${id}`);
  }
  showPanel("t1", { topic: "b1" });
  return store;
}

test("Alt+/ opens the panel and asks for the caret in its input", async () => {
  const store = createStore();
  mainChat(store);
  const { page, done } = await mount(store);
  expect(await press(store, "Slash", typingInChat, { altKey: true })).toBe(true);
  expect(panelOf("t1").open).toBe(true);
  expect((document as any).activeElement.attributes["aria-label"]).toBe("Ask on the side");
  await done();
});

test("Shift+arrows step topics from outside the input or from an empty one, and select text in a full one", async () => {
  const store = twoAnswered();
  const { done } = await mount(store);
  expect(await press(store, "ArrowRight", typingInPanel("half a thought"), { shiftKey: true })).toBe(false);
  expect(panelOf("t1").topic).toBe("b1");
  await press(store, "ArrowRight", typingInPanel(""), { shiftKey: true });
  expect(panelOf("t1").topic).toBe("b2");
  await press(store, "ArrowLeft", inPanel, { shiftKey: true });
  expect(panelOf("t1").topic).toBe("b1");
  await done();
});

test("the letters never fire while typing, in the panel's input or the chat's", async () => {
  const store = twoAnswered();
  const { done } = await mount(store);
  for (const code of ["KeyC", "KeyF", "KeyB", "KeyS", "Delete"]) {
    expect(await press(store, code, typingInPanel("text"))).toBe(false);
    expect(await press(store, code, typingInChat)).toBe(false);
  }
  expect(requests.filter((each) => each.body)).toEqual([]);
  await done();
});

test("with focus on the panel, c copies, s runs a subtask, and Delete asks before it discards", async () => {
  const store = twoAnswered();
  answerWith(() => Response.json({ thread: "s9" }));
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => void copied.push(text) }, configurable: true });
  const { page, done } = await mount(store);
  await press(store, "KeyC", inPanel);
  expect(copied).toEqual(["answer b1"]);
  await press(store, "KeyS", inPanel);
  expect(posts().at(-1)).toMatchObject({ url: "/api/threads/b1/promote", body: { subtask: true } });

  await press(store, "Delete", inPanel);
  expect(page.textContent).toContain("Discard this side question? Enter / Esc");
  const confirm = (node: any) => node.attributes?.role === "alertdialog";
  const keep = { key: "Escape", preventDefault() {}, stopPropagation() {} };
  await act(async () => propsOf(page, confirm).onKeyDown(keep));
  expect(page.textContent).not.toContain("Discard this side question?");
  expect(requests.some((each) => each.url.endsWith("/archive"))).toBe(false);

  // The subtask that "s" started isn't in this store, so the panel is on the newest topic.
  await press(store, "Delete", inPanel);
  await act(async () => propsOf(page, confirm).onKeyDown({ ...keep, key: "Enter" }));
  expect(posts().at(-1)).toMatchObject({ url: "/api/threads/b2/archive", body: { archived: true } });
  await done();
});
