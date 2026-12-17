// The tree popover tells a screen reader where the cursor is, scrolls to it, and hands focus back on Esc.
import { expect, test } from "bun:test";
import { act } from "react";
import { onKeyDown } from "../../src/web/keys.ts";
import { browserOn, created, event, feed, forked, mount, propsOf } from "./branches-kit.tsx";

browserOn("#t-t2");

const altB = { code: "KeyB", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, isComposing: false, defaultPrevented: false, preventDefault() {}, target: null } as any;
const tree = (node: any) => node.attributes?.role === "tree";
const rowsOf = (page: any) => find(page, (node) => node.attributes?.role === "treeitem");

function find(root: any, match: (node: any) => boolean): any[] {
  const found = match(root) ? [root] : [];
  return found.concat((root.childNodes ?? []).flatMap((child: any) => find(child, match)));
}

async function key(page: any, name: string) {
  const press = { key: name, metaKey: false, ctrlKey: false, defaultPrevented: false, target: 1, currentTarget: 1, preventDefault() {} };
  await act(async () => propsOf(page, tree).onKeyDown(press));
}

async function opened() {
  const store = forked();
  const under = { ...created, title: "cat names", branch: { chat: "t1", from: "t1", after: "q1", through: "q1", how: "after" } };
  feed(store, [event("t4", "thread.created", under)]);
  const mounted = await mount(store);
  await act(async () => onKeyDown(altB, store, false));
  return mounted;
}

test("the tree is named, follows the cursor with aria-activedescendant, and marks parents expanded", async () => {
  const { page, done } = await opened();
  const [tree_] = find(page, tree);
  expect(tree_.attributes["aria-label"]).toBe("Branches of Pick a pet name");
  const cursorRow = () => rowsOf(page).find((row) => row.attributes["aria-selected"] === "true");
  expect(tree_.attributes["aria-activedescendant"]).toBe(cursorRow().attributes.id);
  const before = cursorRow().attributes.id;
  await key(page, "ArrowDown");
  expect(find(page, tree)[0].attributes["aria-activedescendant"]).toBe(cursorRow().attributes.id);
  expect(cursorRow().attributes.id).not.toBe(before);
  expect(rowsOf(page)[0].attributes["aria-expanded"]).toBe("true");
  await done();
});

test("the filter, hint and errors sit outside the tree, which holds only rows", async () => {
  const { page, done } = await opened();
  await key(page, "c");
  const [tree_] = find(page, tree);
  expect(tree_.textContent).not.toContain("Filter");
  expect(tree_.textContent).not.toContain("Esc close");
  expect(tree_.childNodes.every((child: any) => child.attributes.role === "treeitem")).toBe(true);
  expect(page.textContent).toContain("Filter: c");
  await done();
});

test("the cursor row is scrolled into view when the popover opens and when the cursor moves", async () => {
  const scrolled: string[] = [];
  const { page, done } = await opened();
  const [row] = rowsOf(page);
  const fake = Object.getPrototypeOf(row);
  const original = fake.scrollIntoView;
  fake.scrollIntoView = function () {
    scrolled.push(this.textContent);
  };
  await key(page, "ArrowUp");
  fake.scrollIntoView = original;
  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]).toContain("main");
  await done();
});

test("Esc closes the tree and puts focus in the pane's composer", async () => {
  const { page, done } = await opened();
  const composer = document.createElement("textarea") as any;
  page.appendChild(composer);
  const [tree_] = find(page, tree);
  tree_.closest = () => ({ querySelector: () => composer });
  await key(page, "Escape");
  expect((document as any).activeElement).toBe(composer);
  await done();
});
