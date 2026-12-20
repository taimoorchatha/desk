// The branch items of the right-click menu: which message gets which, and
// that each presses the same button a click would, files form included.
import { expect, test } from "bun:test";
import { act } from "react";
import { buildMenu, type ItemRow } from "../../src/web/packages/context/build.ts";
import type { MenuItem, Picked } from "../../src/web/packages/context/item.ts";
import { branchMenuItems } from "../../src/web/packages/branches/menu.ts";
import type { Store } from "../../src/web/store.ts";
import { answerWith, browserOn, event, feed, forked, mount, propsOf, requests } from "./branches-kit.tsx";

browserOn("#t-t1");

const base = (store: Store, thread = "t1") => ({ store, thread });
const registry = { items: branchMenuItems as MenuItem[], commands: new Set<string>(), bindings: [] };
const message = (thread: string, event: string, element: Element = {} as Element): Picked => ({ target: { kind: "message", thread, event }, element });
const titles = (store: Store, picked: Picked, thread = "t1") => buildMenu(picked, base(store, thread), registry).map((row) => (row.kind === "item" ? row.title : "-"));
const branchPosts = () => requests.filter((each) => each.url === "/api/threads/t1/branch");

test("a reply gets Branch from here; your message gets Retry and Edit", () => {
  const store = forked();
  expect(titles(store, message("t1", "a1"))).toEqual(["Branch from here"]);
  expect(titles(store, message("t1", "q1"))).toEqual(["Retry in new branch", "Edit in new branch"]);
});

test("a declined reply with no words has no Branch from here, as it has no button", () => {
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const store = forked("dog names", () => [
    event("t1", "msg.assistant", { executionId: "x2", model: "m", content: [], stopReason: "refusal", usage }, "r1"),
  ]);
  expect(titles(store, message("t1", "r1"))).toEqual([]);
});

test("a message desk wrote for another chat, a missing event and a side question's thread get none", () => {
  const store = forked("dog names", () => [event("t1", "msg.user", { text: "from a peer", clientId: "c7", from: { peer: "t9" } }, "peer1")]);
  expect(titles(store, message("t1", "peer1"))).toEqual([]);
  expect(titles(store, message("t1", "nope"))).toEqual([]);
  feed(store, [event("t5", "thread.created", { title: "side", model: "m", effort: "medium", system: "s", branch: { chat: "t1", from: "t1", after: "a1", through: "e5", how: "btw" }, kind: "btw" })]);
  expect(titles(store, message("t5", "a1"), "t5")).toEqual([]);
});

test("a message's items follow a selection's, below a separator", () => {
  const store = forked();
  const selection: Picked = { target: { kind: "selection", text: "Rex" }, element: {} as Element, within: message("t1", "a1") };
  expect(titles(store, selection)).toEqual(["Branch from here"]);
});

async function press(rows: ReturnType<typeof buildMenu>, title: string) {
  const row = rows.find((each): each is ItemRow => each.kind === "item" && each.title === title)!;
  await act(async () => void row.item.run!(row.ctx, ""));
}

// The fake DOM has no contains(); the scope holds what it is the ancestor of.
function allowContains(page: any) {
  Object.getPrototypeOf(page).contains = function (node: any) {
    for (let each = node; each; each = each.parentNode) if (each === this) return true;
    return false;
  };
}

// A made branch replaces this tab, so each item gets its own page.
test.each([
  ["a1", "Branch from here", "after"],
  ["q1", "Retry in new branch", "after"],
  ["q1", "Edit in new branch", "edit"],
])("%s: %s posts the branch its button posts", async (at, title, how) => {
  const store = forked();
  answerWith(() => Response.json({ thread: "t3" }));
  const { page, done } = await mount(store);
  allowContains(page);
  await press(buildMenu(message("t1", at, page), base(store), registry), title);
  expect(branchPosts()[0]!.body).toMatchObject({ at, how });
  await done();
});

test("only the message inside the scope answers", async () => {
  const store = forked();
  answerWith(() => Response.json({ thread: "t3" }));
  const { page, done } = await mount(store);
  allowContains(page);
  const elsewhere = { contains: () => false } as unknown as Element;
  await press(buildMenu(message("t1", "a1", elsewhere), base(store), registry), "Branch from here");
  expect(branchPosts()).toHaveLength(0);
  await done();
});

test("a later file change shows the files form under the message, as the button does", async () => {
  const call = { type: "tool_use", id: "call1", name: "write_file", input: {} };
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const store = forked("dog names", () => [
    event("t1", "msg.user", { text: "write it", clientId: "c9" }, "q3"),
    event("t1", "execution.started", { executionId: "x2" }),
    event("t1", "msg.assistant", { executionId: "x2", model: "m", content: [call], stopReason: "tool_use", usage }),
    event("t1", "checkpoint.created", { executionId: "x2", step: 1, commit: "abc" }, "cp2"),
  ]);
  answerWith((url) => (url.endsWith("/changes") ? Response.json({ files: ["a.txt"] }) : Response.json({ thread: "t3" })));
  const { page, done } = await mount(store);
  allowContains(page);
  await press(buildMenu(message("t1", "a1", page), base(store), registry), "Branch from here");
  expect(branchPosts()).toHaveLength(0);
  expect(page.textContent).toContain("1 file: a.txt");
  expect(propsOf(page, (node) => node.tagName === "form")).toBeDefined();
  await done();
});
