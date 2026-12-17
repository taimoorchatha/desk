// The branch bar and its tree popover.
import { expect, test } from "bun:test";
import { act } from "react";
import { onKeyDown } from "../../src/web/keys.ts";
import { createStore } from "../../src/web/store.ts";
import { browserOn, created, event, feed, forked, mount, propsOf, requests } from "./branches-kit.tsx";

browserOn("#t-t2");

const altB = { code: "KeyB", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, isComposing: false, defaultPrevented: false, preventDefault() {}, target: null } as any;
const tree = (node: any) => node.attributes?.role === "tree";
// What the popover shows, apart from the sidebar and the tabs that name the same branches.
function shown(node: any): string {
  if (node.attributes?.role === "tree") return node.textContent;
  return (node.childNodes ?? []).map(shown).join("");
}

async function key(page: any, name: string) {
  const press = { key: name, metaKey: false, ctrlKey: false, defaultPrevented: false, preventDefault() { press.defaultPrevented = true; } };
  await act(async () => propsOf(page, tree).onKeyDown(press));
  return press;
}

test("a chat with branches shows where you are among them, and Alt+B opens the tree", async () => {
  const store = forked();
  let saved = "";
  (globalThis as any).localStorage = { getItem: () => null, setItem: (_: string, value: string) => (saved = value) };
  const { page, done } = await mount(store);
  expect(page.textContent).toContain("⑂ dog names ▾");
  expect(page.textContent).toContain("2 of 2 branches");
  await act(async () => onKeyDown(altB, store, false));
  expect(page.textContent).toContain('dog namesfrom desk\'s reply "Rex is a fine name"');

  await key(page, "ArrowUp");
  await key(page, "Enter");
  expect(JSON.parse(saved).root.tabs.map((tab: any) => tab.thread)).toEqual(["t1"]);
  expect(propsOf(page, tree)).toBeUndefined();
  await done();
});

test("Esc closes the popover and is taken, so it never also stops the reply", async () => {
  const store = forked();
  const { page, done } = await mount(store);
  await act(async () => onKeyDown(altB, store, false));
  expect((await key(page, "Escape")).defaultPrevented).toBe(true);
  expect(propsOf(page, tree)).toBeUndefined();
  await done();
});

test("a chat with one branch has no bar, but Alt+B still shows main", async () => {
  (globalThis as any).location.hash = "#t-t1";
  const store = createStore();
  feed(store, [event("t1", "thread.created", created)]);
  const { page, done } = await mount(store);
  expect(page.textContent).not.toContain("branches");
  await act(async () => onKeyDown(altB, store, false));
  expect(propsOf(page, tree)).toBeDefined();
  expect(page.textContent).toContain("main");
  await done();
});

// Three branches under main, one of them under another.
function bushy() {
  const store = forked();
  const under = (from: string, after: string, title: string) => ({ ...created, title, branch: { chat: "t1", from, after, through: after, how: "after" } });
  feed(store, [
    event("t3", "thread.created", under("t2", "q2", "shorter ones")),
    event("t4", "thread.created", under("t1", "q1", "cat names")),
  ]);
  return store;
}

async function opened(store: ReturnType<typeof forked>) {
  const mounted = await mount(store);
  await act(async () => onKeyDown(altB, store, false));
  return mounted;
}

test("left folds a row and goes to its parent, right unfolds and goes to its child", async () => {
  const { page, done } = await opened(bushy());
  await key(page, "ArrowLeft");
  expect(shown(page)).not.toContain("shorter ones");
  await key(page, "ArrowRight");
  expect(shown(page)).toContain("shorter ones");
  await key(page, "ArrowRight");
  expect(propsOf(page, (node) => node.attributes?.["aria-selected"] === "true" && node.textContent.includes("shorter ones"))).toBeDefined();
  await key(page, "ArrowLeft");
  await key(page, "ArrowLeft");
  expect(propsOf(page, (node) => node.attributes?.["aria-selected"] === "true" && node.textContent.includes("dog names"))).toBeDefined();
  await done();
});

test("typing filters by title or origin and Esc clears it before it closes", async () => {
  const { page, done } = await opened(bushy());
  for (const letter of "cat") await key(page, letter);
  expect(page.textContent).toContain("Filter: cat");
  expect(shown(page)).not.toContain("dog names");
  await key(page, "Escape");
  expect(shown(page)).toContain("dog names");
  expect(propsOf(page, tree)).toBeDefined();
  await done();
});

test("Delete asks first, then archives the branch; the chat's first thread can't be archived here", async () => {
  const { page, done } = await opened(bushy());
  await key(page, "Delete");
  expect(page.textContent).toContain('Archive "dog names"? Enter / Esc');
  await key(page, "Escape");
  expect(propsOf(page, tree)).toBeDefined();
  await key(page, "Delete");
  await key(page, "Enter");
  expect(requests).toContainEqual({ url: "/api/threads/t2/archive", body: { archived: true } });
  await key(page, "ArrowUp");
  await key(page, "Delete");
  expect(page.textContent).not.toContain("Archive \"main\"");
  await done();
});

test("F2 renames in place: Enter saves through the rename route", async () => {
  const { page, done } = await opened(bushy());
  await key(page, "F2");
  const field = (node: any) => node.tagName === "input" && node.attributes["aria-label"] === "Branch name";
  await act(async () => propsOf(page, field).onKeyDown({ key: "Enter", preventDefault() {}, currentTarget: { value: " puppies " } }));
  expect(requests).toContainEqual({ url: "/api/threads/t2/rename", body: { title: "puppies" } });
  expect(propsOf(page, field)).toBeUndefined();
  await done();
});

test("F2 then Enter with no edit sends nothing, so a live label is never stored as a name", async () => {
  const store = bushy();
  feed(store, [event("t5", "thread.created", { ...created, branch: { chat: "t1", from: "t1", after: "q1", through: "q1", how: "after" } })]);
  const { page, done } = await opened(store);
  const field = (node: any) => node.tagName === "input" && node.attributes["aria-label"] === "Branch name";
  const enter = async () => act(async () => propsOf(page, field).onKeyDown({ key: "Enter", preventDefault() {}, currentTarget: { value: propsOf(page, field).defaultValue } }));
  const select = (text: string) => act(async () => propsOf(page, (node) => node.attributes?.role === "treeitem" && node.textContent.includes(text)).onClick());
  await select("Retry");
  await key(page, "F2");
  expect(propsOf(page, field).defaultValue).toBe("");
  expect(propsOf(page, field).placeholder).toBe("Retry: Pick a pet name");
  await enter();
  await select("main");
  await key(page, "F2");
  expect(propsOf(page, field).defaultValue).toBe("");
  expect(propsOf(page, field).placeholder).toBe("Pick a pet name");
  await enter();
  expect(requests.filter((request) => request.url.endsWith("/rename"))).toEqual([]);
  await done();
});
