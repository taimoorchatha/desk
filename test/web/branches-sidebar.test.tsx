// The sidebar keeps one row per chat: its branches and side questions are not rows.
import { expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { browserOn, click, created, event, feed, forked, mount, propsOf } from "./branches-kit.tsx";

browserOn("#t-t1");

function withSideQuestion() {
  const store = forked();
  const aside = { chat: "t1", from: "t1", after: "a1", through: "e5", how: "btw" };
  feed(store, [event("t3", "thread.created", { ...created, title: "quick aside", kind: "btw", branch: aside })]);
  return store;
}

test("one row per chat: no branch and no side question is listed", () => {
  const html = renderToStaticMarkup(<App store={withSideQuestion()} />);
  expect(html).toContain('href="#t-t1"');
  expect(html).not.toContain('href="#t-t2"');
  // The chat itself draws the side question's chip (tangents package); the sidebar never lists it.
  expect(html.slice(0, html.indexOf("<main"))).not.toContain("quick aside");
});

test("archiving the chat moves it, with its branches, into Archived", () => {
  const store = forked();
  feed(store, [event("t1", "thread.archived", { archived: true })]);
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("Archived (1)");
  expect(html).not.toContain("Archived (2)");
});

test("clicking the chat's row opens the branch you last viewed, and viewing one remembers it", async () => {
  const remembered = new Map<string, string>([["desk.lastBranch.t1", "t2"]]);
  let saved = "";
  (globalThis as any).localStorage = {
    getItem: (key: string) => remembered.get(key) ?? null,
    setItem: (key: string, value: string) => (key === "desk.panes" ? (saved = value) : remembered.set(key, value)),
  };
  const { page, done } = await mount(forked());
  expect(remembered.get("desk.lastBranch.t1")).toBe("t1");
  remembered.set("desk.lastBranch.t1", "t2");
  let prevented = false;
  const row = (node: any) => node.tagName === "a" && node.attributes.href === "#t-t1";
  await act(async () => propsOf(page, row).onClick({ preventDefault: () => (prevented = true), metaKey: false, ctrlKey: false }));
  expect(prevented).toBe(true);
  expect(JSON.stringify(JSON.parse(saved).root.tabs)).toContain("t2");
  await done();
});

test("a chat with branches shows how many, and unfolds them as indented rows", async () => {
  const store = forked();
  const under = (from: string, title: string) => ({ ...created, title, branch: { chat: "t1", from, after: "q1", through: "q1", how: "after" } });
  feed(store, [event("t3", "thread.created", under("t2", "shorter ones")), event("t4", "thread.created", under("t3", "tiny ones"))]);
  const { page, done } = await mount(store);
  expect(page.textContent).not.toContain("tiny ones");
  await click(page, "▸ ⑂ 3");
  const link = (title: string) => propsOf(page, (node) => node.tagName === "a" && node.attributes.href === `#t-${title}`);
  expect(link("t2")).toBeDefined();
  expect(link("t4")).toBeDefined();
  expect(page.textContent).toContain("tiny ones");
  await done();
});

const running = (thread: string) => event(thread, "execution.started", { executionId: `x-${thread}` });

test("a running branch is named on the chat's row, and its status opens that branch", async () => {
  let saved = "";
  (globalThis as any).localStorage = { getItem: () => null, setItem: (_: string, value: string) => (saved = value) };
  const store = forked();
  feed(store, [running("t2")]);
  const { page, done } = await mount(store);
  await click(page, "● dog names replying");
  expect(JSON.stringify(JSON.parse(saved).root.tabs)).toContain("t2");
  await done();
});

test("an ask waiting in a branch wins over replying, and several branches open the tree", async () => {
  const store = forked();
  const second = { ...created, title: "cat names", branch: { chat: "t1", from: "t1", after: "q1", through: "q1", how: "after" } };
  feed(store, [event("t3", "thread.created", second), running("t2"), running("t3")]);
  store.apply({ type: "synced", cursor: store.get().cursor });
  const { page, done } = await mount(store);
  expect(page.textContent).toContain("● 2 branches replying");
  await click(page, "● 2 branches replying");
  expect(propsOf(page, (node) => node.attributes?.role === "tree")).toBeDefined();
  const ask = event("t3", "perm.asked", { askId: "k1", callId: "c1", executionId: "x-t3", tool: "run_command", reason: "r" });
  await act(async () => {
    feed(store, [ask]);
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  expect(page.textContent).toContain("! cat names needs you");
  await done();
});
