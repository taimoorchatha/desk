// On a Mac, Option types a character; the branch keys still win in the message box and are taken.
import { expect, test } from "bun:test";
import { act } from "react";
import { onKeyDown } from "../../src/web/keys.ts";
import { browserOn, created, event, feed, forked, mount, propsOf } from "./branches-kit.tsx";

browserOn("#t-t2");

const tree = (node: any) => node.attributes?.role === "tree";
const messageBox = { nodeName: "TEXTAREA", isContentEditable: false };

function alt(code: string): any {
  const press: any = { code, target: messageBox, metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, isComposing: false, defaultPrevented: false };
  press.preventDefault = () => (press.defaultPrevented = true);
  return press;
}

test("Alt+B opens the tree from the message box on a Mac, and the press is taken so ∫ isn't typed", async () => {
  const store = forked();
  const { page, done } = await mount(store);
  const press = alt("KeyB");
  await act(async () => onKeyDown(press, store, true));
  expect(propsOf(page, tree)).toBeDefined();
  expect(press.defaultPrevented).toBe(true);
  await done();
});

test("Alt+, Alt+. and Alt+P move between branches from the message box on a Mac", async () => {
  let saved = "";
  (globalThis as any).localStorage = { getItem: () => null, setItem: (_: string, value: string) => (saved = value) };
  const store = forked();
  feed(store, [event("t3", "thread.created", { ...created, branch: { chat: "t1", from: "t1", after: "a1", through: "e5", how: "after" } }), event("t3", "msg.user", { text: "Another", clientId: "c9" })]);
  const { done } = await mount(store);
  const taken: boolean[] = [];
  for (const code of ["Comma", "Period", "KeyP"]) {
    const press = alt(code);
    await act(async () => onKeyDown(press, store, true));
    taken.push(press.defaultPrevented);
  }
  expect(taken).toEqual([true, true, true]);
  expect(saved).not.toBe("");
  await done();
});
