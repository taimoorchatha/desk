// What the YOLO package tests share: a thread's events, a fake desk that
// answers the YOLO routes and records every POST, and a mounted page.
import { act, type ReactNode } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
export function event(type: string, data: unknown, thread = "t1"): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

export function thread(...after: [string, unknown][]): { store: Store; events: StoredEvent[] } {
  const store = createStore();
  const events = [event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s", workspace: "/home/me/ws" })];
  for (const [type, data] of after) events.push(event(type, data));
  for (const each of events) store.apply({ type: "event", event: each });
  return { store, events };
}

export const on = (mode: "yolo" | "yolo_network", extra = {}): [string, unknown] => ["perm.mode_changed", { mode, by: "owner", capTokens: 2_000_000, ...extra }];

export const desk = {
  posted: [] as { url: string; body: any }[],
  yolo: {} as Record<string, unknown>,
  folder: {} as Record<string, unknown>,
  changes: { files: [] as string[], workspace: "/home/me/ws", current: true },
  answer: () => Response.json({ changed: true }),
};
const realFetch = globalThis.fetch;
export function fakeDesk() {
  desk.posted = [];
  desk.yolo = { available: true, network: true, capTokens: 2_000_000, offAfterClosedMinutes: 10, riskCheck: true };
  desk.folder = {};
  desk.changes = { files: [], workspace: "/home/me/ws", current: true };
  desk.answer = () => Response.json({ changed: true });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      desk.posted.push({ url, body: JSON.parse(String(init.body)) });
      return desk.answer();
    }
    if (url === "/api/yolo") return Response.json(desk.yolo);
    if (url.endsWith("/changes")) return Response.json(desk.changes);
    return Response.json(desk.folder);
  }) as typeof fetch;
}
export function restoreFetch() {
  globalThis.fetch = realFetch;
}

const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(root: any, match: (node: any) => boolean): any {
  if (match(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
  return null;
}

export async function mount(store: Store, element: ReactNode) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}>{element}</StoreContext.Provider>));
  const named = (label: string) => find(dom.container, (node) => node.tagName === "button" && node.textContent === label);
  const select = () => find(dom.container, (node) => node.tagName === "select");
  return {
    html: () => dom.container,
    text: () => dom.container.textContent as string,
    has: (label: string) => named(label) !== null,
    button: (label: string) => propsOf(named(label)),
    click: (label: string) => act(async () => propsOf(named(label)).onClick()),
    choose: (value: string) => act(async () => propsOf(select()).onChange({ target: { value } })),
    selectDisabled: () => propsOf(select()).disabled === true,
    options: () => select().childNodes.map((node: any) => ({ value: propsOf(node).value, disabled: propsOf(node).disabled === true, title: propsOf(node).title })),
    classOf: (match: string) => propsOf(find(dom.container, (node) => node.textContent?.includes(match) && propsOf(node)?.className))?.className,
    async unmount() {
      await act(async () => root.unmount());
      dom.uninstall();
    },
  };
}
