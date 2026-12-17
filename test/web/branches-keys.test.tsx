// Alt+, and Alt+. step between the branches at this branch's fork; Alt+P goes to its parent.
import { expect, test } from "bun:test";
import { act } from "react";
import { onKeyDown } from "../../src/web/keys.ts";
import { browserOn, created, event, feed, forked, mount } from "./branches-kit.tsx";

browserOn("#t-t2");

// main, and two answers after its first reply: t2 and t3.
function threeWays() {
  const store = forked();
  const branch = { chat: "t1", from: "t1", after: "a1", through: "e5", how: "after" };
  feed(store, [event("t3", "thread.created", { ...created, branch }), event("t3", "msg.user", { text: "Another idea", clientId: "c5" })]);
  return store;
}

// Presses Alt+<code> and says which thread the tab shows afterwards.
async function press(code: string, hash: string): Promise<string> {
  (globalThis as any).location.hash = hash;
  let saved = "";
  (globalThis as any).localStorage = { getItem: () => null, setItem: (_: string, value: string) => (saved = value) };
  const store = threeWays();
  const { done } = await mount(store);
  const alt = { code, metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, isComposing: false, defaultPrevented: false, preventDefault() {}, target: null } as any;
  await act(async () => onKeyDown(alt, store, false));
  await done();
  return JSON.parse(saved).root.tabs.map((tab: any) => tab.thread).join();
}

test("Alt+. and Alt+, step to the next and previous branch at this fork", async () => {
  expect(await press("Period", "#t-t2")).toBe("t3");
  expect(await press("Comma", "#t-t2")).toBe("t1");
  expect(await press("Period", "#t-t3")).toBe("t3");
});

test("on the first thread they step at the lowest switcher in its view", async () => {
  expect(await press("Period", "#t-t1")).toBe("t2");
  expect(await press("Comma", "#t-t1")).toBe("t1");
});

test("Alt+P goes to the parent, and does nothing on the first thread", async () => {
  expect(await press("KeyP", "#t-t2")).toBe("t1");
  expect(await press("KeyP", "#t-t1")).toBe("t1");
});
