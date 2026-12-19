// A chat to compact, a fetch that records what the page asks desk, and a
// client render to click in, for the compaction package's tests.
import { act, type ReactNode } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
export function event(type: string, data: unknown, id = `e${cursor + 1}`, thread = "t1"): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

export const created = (extra = {}) => event("thread.created", { title: "T", model: "claude-sonnet-5-5", effort: "medium", system: "s", ...extra });
export const ask = (text: string, id: string) => event("msg.user", { text, clientId: id }, id);
// input: the whole request the reply answered, as its usage says.
export const answer = (id: string, parent: string, input: number, text = "ok", output = 10) => ({
  ...event("msg.assistant", { executionId: `x-${id}`, model: "claude-sonnet-5-5", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage: { input, output, cacheRead: 0, cacheWrite: 0 } }, id),
  parent,
});

// Three exchanges whose requests were 10,000, 30,000 and 60,000 tokens; the
// chat is 65,000 now, all but one token of it conversation.
export function threeExchanges(): StoredEvent[] {
  cursor = 0;
  return [created(), ask("one", "q1"), answer("a1", "q1", 10_000), ask("two", "q2"), answer("a2", "q2", 30_000), ask("three", "q3"), answer("a3", "q3", 60_000, "ok", 5_000)];
}

export function storeWith(events: StoredEvent[]): Store {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor });
  return store;
}

export type Request = { url: string; method: string; body?: any };
export const requests: Request[] = [];
let answers: (request: Request) => Response | Promise<Response> | undefined = () => undefined;

export function answerWith(next: typeof answers) {
  answers = next;
}

const realFetch = globalThis.fetch;
export function fakeFetch() {
  requests.length = 0;
  answers = () => undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const request = { url, method: init?.method ?? "GET", ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) };
    requests.push(request);
    return (await answers(request)) ?? Response.json({});
  }) as typeof fetch;
}
export function realFetchBack() {
  globalThis.fetch = realFetch;
}

export async function mount(store: Store, ui: ReactNode) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}>{ui}</StoreContext.Provider>));
  return {
    page: dom.container,
    async done() {
      await act(async () => root.unmount());
      dom.uninstall();
    },
  };
}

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
