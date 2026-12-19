// pi's /tree and /fork: typed in the composer, run from the palette's list, or pressed as keys.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { onKeyDown } from "../../src/web/keys.ts";
import { branches } from "../../src/web/packages/branches/index.ts";
import { contributionsOf, register, registeredIds, unregister, type Command, type Keybinding } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";
import { answerWith, browserOn, created, event, feed, forked, mount, requests } from "./branches-kit.tsx";
import { typeAndEnter } from "./tangents-kit.tsx";

browserOn("#t-t1");
afterEach(() => {
  if (!registeredIds().includes(branches.id)) register(branches);
});

const hasTree = (page: any): boolean => page.attributes?.role === "tree" || (page.childNodes ?? []).some(hasTree);
const posts = () => requests.filter((each) => each.body);
const altKey = (code: string) => ({ code, metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, isComposing: false, defaultPrevented: false, preventDefault() {}, target: null }) as any;

test("/tree opens the branch tree, focused, and posts nothing", async () => {
  const { page, done } = await mount(forked());
  expect(hasTree(page)).toBe(false);
  await typeAndEnter(page, "Message", "/tree");
  expect(hasTree(page)).toBe(true);
  expect(posts()).toEqual([]);
  await done();
});

test("/fork branches after the last reply and opens the new branch", async () => {
  let saved = "";
  (globalThis as any).localStorage = { getItem: () => null, setItem: (_: string, value: string) => (saved = value) };
  answerWith((url) => (url.endsWith("/branch") ? Response.json({ thread: "t9" }) : undefined));
  const { page, done } = await mount(forked());
  await typeAndEnter(page, "Message", "/fork");
  expect(posts()).toEqual([{ url: "/api/threads/t1/branch", body: { at: "a1", how: "after", clientId: expect.any(String) } }]);
  expect(saved).toContain("t9");
  await done();
});

test("/fork with text sends it as the new branch's first message", async () => {
  answerWith((url) => (url.endsWith("/branch") ? Response.json({ thread: "t9" }) : undefined));
  const { page, done } = await mount(forked());
  await typeAndEnter(page, "Message", "/fork try cat names");
  const [branch, message] = posts();
  expect(branch!.url).toBe("/api/threads/t1/branch");
  expect(message).toEqual({ url: "/api/threads/t9/messages", body: { text: "try cat names", clientId: expect.any(String) } });
  await done();
});

test("a /fork whose message failed reuses both ids, so a branch and a message are made once", async () => {
  let refuse = true;
  answerWith((url) => {
    if (url.endsWith("/branch")) return Response.json({ thread: "t9" });
    if (url.endsWith("/messages") && refuse) return new Response("no", { status: 500 });
  });
  const { page, done } = await mount(forked());
  await typeAndEnter(page, "Message", "/fork again");
  refuse = false;
  await typeAndEnter(page, "Message", "/fork again");
  const [firstBranch, firstMessage, secondBranch, secondMessage] = posts();
  expect(secondBranch!.body.clientId).toBe(firstBranch!.body.clientId);
  expect(secondMessage!.body.clientId).toBe(firstMessage!.body.clientId);
  await done();
});

test("/fork in a chat with no message says what to do", async () => {
  const store = createStore();
  feed(store, [event("t1", "thread.created", created)]);
  const { page, done } = await mount(store);
  await typeAndEnter(page, "Message", "/fork");
  expect(page.textContent).toContain("Send a message first");
  expect(posts()).toEqual([]);
  await done();
});

test("Alt+T opens the tree and Alt+F forks, each through a command the owner can rebind", async () => {
  answerWith((url) => (url.endsWith("/branch") ? Response.json({ thread: "t9" }) : undefined));
  const store = forked();
  const { page, done } = await mount(store);
  await act(async () => onKeyDown(altKey("KeyT"), store, false));
  expect(hasTree(page)).toBe(true);
  await act(async () => onKeyDown(altKey("KeyF"), store, false));
  expect(posts().map((each) => each.url)).toEqual(["/api/threads/t1/branch"]);
  const keys = contributionsOf("keybinding") as Keybinding[];
  const commands = contributionsOf("command") as Command[];
  for (const keys_ of ["Alt+T", "Alt+F"]) {
    const bound = keys.find((each) => each.keys === keys_)!;
    expect(commands.some((each) => each.id === bound.command)).toBe(true);
  }
  await done();
});

test("with the branches package off, neither command is offered", () => {
  const offered = () => (contributionsOf("command") as Command[]).filter((each) => each.slash === "tree" || each.slash === "fork").length;
  expect(offered()).toBe(2);
  unregister(branches.id);
  expect(offered()).toBe(0);
});
