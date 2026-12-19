// What the branch UI tests share: a chat with a branch in a store, a browser
// that answers every request from a list, and ways to find and press buttons.
import { act } from "react";
import { afterEach, beforeEach } from "bun:test";
import { App } from "../../src/web/app.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
export function event(thread: string, type: string, data: unknown, id = `e${cursor + 1}`): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const reply = (executionId: string, text: string) => ({ executionId, model: "m", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage });
export const created = { title: "New thread", model: "m", effort: "medium", system: "s" };

export function feed(store: Store, events: StoredEvent[]) {
  for (const each of events) store.apply({ type: "event", event: each });
}

// main answered "Pick a pet name" (q1, a1); t2 forked after that answer and
// has its own question (q2). `more` is stored in main afterwards.
export function forked(title = "dog names", more: () => StoredEvent[] = () => []) {
  cursor = 0;
  const store = createStore();
  const branch = { chat: "t1", from: "t1", after: "a1", through: "e5", how: "after" };
  feed(store, [
    event("t1", "thread.created", created),
    event("t1", "msg.user", { text: "Pick a pet name", clientId: "c1" }, "q1"),
    event("t1", "execution.started", { executionId: "x1" }),
    event("t1", "msg.assistant", reply("x1", "Rex is a fine name"), "a1"),
    event("t1", "execution.ended", { executionId: "x1", outcome: "done" }),
    event("t2", "thread.created", { ...created, title, branch }),
    event("t2", "msg.user", { text: "Shorter ones", clientId: "c2" }, "q2"),
    ...more(),
  ]);
  return store;
}

// Requests the page made, as a test's fetch answers them from `answers`.
export const requests: { url: string; body?: any }[] = [];
export let answers: (url: string) => Response | undefined = () => undefined;
export function answerWith(next: typeof answers) {
  answers = next;
}

export function browserOn(hash: string) {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    requests.length = 0;
    answers = () => undefined;
    (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
    (globalThis as any).location = { hash, pathname: "/", search: "" };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      requests.push(init?.body ? { url, body: JSON.parse(String(init.body)) } : { url });
      return answers(url) ?? Response.json({}, { status: url === "/api/status" ? 500 : 200 });
    }) as typeof fetch;
  });
  afterEach(() => {
    delete (globalThis as any).location;
    delete (globalThis as any).localStorage;
    delete (globalThis as any).matchMedia;
    globalThis.fetch = realFetch;
  });
}

// The page rendered into a fake DOM; `done` removes it.
export async function mount(store: Store) {
  const dom = installDom();
  // The fake DOM has no querySelector; Esc in the tree looks for the pane's message box with one,
  // and the tangent panel for ".messages" and ".composer".
  const fake = Object.getPrototypeOf(dom.container);
  fake.getBoundingClientRect ??= () => ({ top: 0 });
  fake.querySelector ??= function (selector: string): any {
    const matches = (node: any) => (selector.startsWith(".") ? node.attributes?.class?.split(" ").includes(selector.slice(1)) : node.tagName === selector);
    for (const child of this.childNodes) if (matches(child) || child.querySelector?.(selector)) return matches(child) ? child : child.querySelector(selector);
    return null;
  };
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<App store={store} />));
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { page: dom.container, done };
}

// The props React gave the first element `match` picks.
export function propsOf(root: any, match: (node: any) => boolean): any {
  let found: any;
  const walk = (node: any) => {
    if (!found && match(node)) found = node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}

export const button = (text: string) => (node: any) => node.tagName === "button" && node.textContent === text;
export const click = (page: any, text: string) => act(async () => propsOf(page, button(text)).onClick({ preventDefault() {}, metaKey: false, ctrlKey: false }));
