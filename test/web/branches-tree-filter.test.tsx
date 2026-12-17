// The tree's keys act on the row the owner can see, even when a filter hides the cursor.
import { expect, test } from "bun:test";
import { act } from "react";
import { onKeyDown } from "../../src/web/keys.ts";
import { browserOn, created, event, feed, forked, mount, propsOf, requests } from "./branches-kit.tsx";

browserOn("#t-t2");

const altB = { code: "KeyB", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, isComposing: false, defaultPrevented: false, preventDefault() {}, target: null } as any;
const tree = (node: any) => node.attributes?.role === "tree";

async function key(page: any, name: string) {
  const press = { key: name, metaKey: false, ctrlKey: false, defaultPrevented: false, target: 1, currentTarget: 1, preventDefault() { press.defaultPrevented = true; } };
  await act(async () => propsOf(page, tree).onKeyDown(press));
  return press;
}

async function opened() {
  const store = forked();
  const under = (from: string, after: string, title: string) => ({ ...created, title, branch: { chat: "t1", from, after, through: after, how: "after" } });
  feed(store, [event("t4", "thread.created", under("t1", "q1", "cat names"))]);
  const saved: string[] = [];
  (globalThis as any).localStorage = { getItem: () => null, setItem: (_: string, value: string) => saved.push(value) };
  const mounted = await mount(store);
  await act(async () => onKeyDown(altB, store, false));
  return { ...mounted, saved };
}

test("a filter that hides the cursor moves it to the first match, and Enter opens that row", async () => {
  const { page, saved, done } = await opened();
  for (const letter of "cat") await key(page, letter);
  await key(page, "Enter");
  expect(JSON.parse(saved.at(-1)!).root.tabs.map((tab: any) => tab.thread)).toContain("t4");
  await done();
});

test("Delete after a filter archives the visible branch, and never offers the chat's root", async () => {
  const { page, done } = await opened();
  for (const letter of "cat") await key(page, letter);
  await key(page, "Delete");
  expect(page.textContent).toContain('Archive "cat names"?');
  await key(page, "Enter");
  expect(requests).toContainEqual({ url: "/api/threads/t4/archive", body: { archived: true } });
  expect(requests.some((request) => request.url === "/api/threads/t1/archive")).toBe(false);

  await key(page, "Escape");
  for (const letter of "main") await key(page, letter);
  await key(page, "Delete");
  expect(page.textContent).not.toContain("Archive");
  expect(page.textContent).toContain("Filter: main");
  await done();
});

test("a filter that matches nothing can still be cleared, and Esc is taken so it never stops the reply", async () => {
  const { page, done } = await opened();
  await key(page, "z");
  expect(page.textContent).toContain("Filter: z");
  await key(page, "Backspace");
  expect(page.textContent).not.toContain("Filter:");
  await key(page, "z");
  expect((await key(page, "Escape")).defaultPrevented).toBe(true);
  expect(page.textContent).not.toContain("Filter:");
  expect(propsOf(page, tree)).toBeDefined();
  await done();
});
