// Where the panel sits: docked beside the chat, or a sheet over the messages
// in a pane narrower than 760 px.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { closePanel, showPanel } from "../../src/web/packages/tangents/state.ts";
import { createStore } from "../../src/web/store.ts";
import { browserOn, mainChat, mount, panelOf } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => closePanel("t1"));

// The fake DOM has no layout, so the pane's width is set on its elements
// after the page is up, and the panel opens into it.
async function openedInPane(width: number) {
  const store = createStore();
  mainChat(store);
  const mounted = await mount(store);
  Object.defineProperty(Object.getPrototypeOf(mounted.page), "clientWidth", { value: width, configurable: true });
  await act(async () => showPanel("t1"));
  return mounted;
}

test("in a wide pane the panel is docked", async () => {
  const { page, done } = await openedInPane(1000);
  expect(panelOf(page).attributes.class).toBe("tangent-panel");
  await done();
});

test("in a pane under 760 px it is a sheet over the messages", async () => {
  const { page, done } = await openedInPane(600);
  expect(panelOf(page).attributes.class).toBe("tangent-panel sheet");
  await done();
});
