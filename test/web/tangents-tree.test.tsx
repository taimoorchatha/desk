// The tree popover's two links to tangents: "Side questions (N)" opens the
// panel, and a subtask that works is marked ◌.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { onKeyDown } from "../../src/web/keys.ts";
import { closePanel, panelOf } from "../../src/web/packages/tangents/state.ts";
import { createStore } from "../../src/web/store.ts";
import { browserOn, clickIn, event, feed, mainChat, mount, topicStarted } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

const altB = { code: "KeyB", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, isComposing: false, defaultPrevented: false, preventDefault() {}, target: null } as any;
function treeBy(store: ReturnType<typeof createStore>) {
  return mount(store).then(async (mounted) => {
    await act(async () => onKeyDown(altB, store, false));
    return mounted;
  });
}

test("Side questions (N) counts the open topics and opens the panel with the caret in it", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "one");
  topicStarted(store, "b2", "btw", "two");
  feed(store, [event("b2", "thread.archived", { archived: true })]);
  const { page, done } = await treeBy(store);
  expect(page.textContent).toContain("Side questions (1)");
  await clickIn(page, "Side questions (1) ›");
  expect(panelOf("t1")).toMatchObject({ open: true, focus: false });
  expect((document as any).activeElement.attributes["aria-label"]).toBe("Ask a follow-up");
  expect(page.textContent).not.toContain("Enter open ·");
  await done();
});

test("with no open topic the tree has no link", async () => {
  const store = createStore();
  mainChat(store);
  const { page, done } = await treeBy(store);
  expect(page.textContent).not.toContain("Side questions");
  await done();
});

test("a running subtask is marked ◌, not ●", async () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "s1", "subtask", "haiku");
  feed(store, [event("s1", "execution.started", { executionId: "xs" })]);
  const { page, done } = await treeBy(store);
  expect(page.textContent).toContain("◌ subtask working");
  expect(page.textContent).not.toContain("● replying");
  await done();
});
