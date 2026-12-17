// The actions under a message: each starts a branch, which opens in this tab
// or, with Mod+click, beside it.
import { expect, test } from "bun:test";
import { act } from "react";
import { answerWith, browserOn, button, click, event, feed, forked, mount, propsOf, requests } from "./branches-kit.tsx";

browserOn("#t-t1");

// The tabs of the saved layout, as the page last wrote it.
let saved = "";
function tabs(): string[][] {
  const layout = JSON.parse(saved);
  const leaves = layout.root.type === "leaf" ? [layout.root] : [layout.root.first, layout.root.second];
  return leaves.map((leaf: any) => leaf.tabs.map((tab: any) => tab.thread));
}

const branchRequest = () => requests.find((each) => each.url === "/api/threads/t1/branch")!;

async function opened(label: string, response: unknown, mod = false) {
  const store = forked();
  feed(store, [event("b2", "thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" })]);
  (globalThis as any).localStorage = { getItem: () => null, setItem: (_: string, value: string) => (saved = value) };
  answerWith(() => Response.json(response));
  const { page, done } = await mount(store);
  await act(async () => propsOf(page, button(label)).onClick({ preventDefault() {}, metaKey: mod, ctrlKey: false }));
  await done();
}

test("Edit in new branch posts the message, leaves its text as the new branch's draft, and replaces this tab", async () => {
  const stored = new Map<string, string>();
  (globalThis as any).sessionStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) };
  await opened("Edit in new branch", { thread: "b2", draft: "Pick a pet name" });
  delete (globalThis as any).sessionStorage;
    expect(branchRequest().body).toMatchObject({ at: "q1", how: "edit" });
  expect(stored.get("desk.draft.b2")).toBe("Pick a pet name");
  expect(tabs()).toEqual([["b2"]]);
});

test("Branch from here continues after the reply, and Mod+click opens it beside", async () => {
  await opened("Branch from here", { thread: "b2" }, true);
  expect(branchRequest().body).toMatchObject({ at: "a1", how: "after" });
  expect(tabs()).toEqual([["t1"], ["b2"]]);
});

test("a refusal shows under the button and opens nothing", async () => {
  const store = forked();
  answerWith(() => new Response("This message is waiting for the reply before it.", { status: 400 }));
  const { page, done } = await mount(store);
  await click(page, "Retry in new branch");
  expect(page.textContent).toContain("waiting for the reply before it");
  await done();
});
