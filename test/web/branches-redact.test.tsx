// Redacting a message that branches share: the dialog says who it reaches,
// and an unsent edit of that message loses its draft.
import { expect, test } from "bun:test";
import { act } from "react";
import { forkPoint } from "../../src/branches/view.ts";
import { answerWith, browserOn, click, created, event, feed, forked, mount, propsOf, requests } from "./branches-kit.tsx";

browserOn("#t-t1");

const submit = (page: any) => act(async () => propsOf(page, (node) => node.tagName === "form").onSubmit({ preventDefault() {} }));

test("the dialog names every branch that holds the message", async () => {
  answerWith((url) => (url.includes("/shared?") ? Response.json({ branches: [{ id: "t1", title: "New thread", archived: false }, { id: "t2", title: "dog names", archived: false }] }) : undefined));
  const { page, done } = await mount(forked());
  await click(page, "Redact");
  expect(requests).toContainEqual({ url: "/api/threads/t1/shared?event=q1" });
  expect(page.textContent).toContain('This is shared by 2 branches of this chat ("main", "dog names"). Redacting it blanks it in all of them.');
  await done();
});

test("a message only one thread holds gets no such line", async () => {
  answerWith((url) => (url.includes("/shared?") ? Response.json({ branches: [{ id: "t1", title: "New thread", archived: false }] }) : undefined));
  const { page, done } = await mount(forked());
  await click(page, "Redact");
  expect(page.textContent).not.toContain("shared by");
  await done();
});

test("redacting a message clears the unsent edit drafts of the branches made to edit it, and no others", async () => {
  const stored = new Map([["desk.draft.t4", "Pick a pet name"], ["desk.draft.t5", "something else"]]);
  (globalThis as any).sessionStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) };
  const store = forked();
  const point = forkPoint(store.viewOf("t1"), "q1", "edit") as { after: string | null; through: string };
  const elsewhere = { chat: "t1", from: "t1", after: "a1", through: "e5", how: "edit" };
  feed(store, [
    event("t4", "thread.created", { ...created, branch: { chat: "t1", from: "t1", ...point, how: "edit" } }),
    event("t5", "thread.created", { ...created, branch: elsewhere }),
  ]);
  const { page, done } = await mount(store);
  await click(page, "Redact");
  await submit(page);
  delete (globalThis as any).sessionStorage;
  expect([...stored.keys()]).toEqual(["desk.draft.t5"]);
  await done();
});
