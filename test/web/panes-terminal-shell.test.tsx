import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { type Item, type Layout } from "../../src/web/packages/panes/layout.ts";
import { register, unregister } from "../../src/web/slots.tsx";
import { createStore, type Store } from "../../src/web/store.ts";

const saved = new Map<string, string>();
const realFetch = globalThis.fetch;
beforeEach(() => {
  saved.clear();
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
});
// Stands in for the terminal package, which draws the panel of kind "terminal".
beforeAll(() => register({ id: "fake-terminal", slots: { panel: { kind: "terminal", render: (p: any) => <p>shell {p.id} in {p.folder}</p> } } }));
afterAll(() => unregister("fake-terminal"));
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

function storeWithChat(thread: string): Store {
  const store = createStore();
  const data = { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" };
  store.apply({ type: "event", event: { id: "e1", origin: "n", originSeq: 1, thread, type: "thread.created", v: 1, at: "1", epoch: 0, data, cursor: 1 } });
  return store;
}

const chat = (thread: string): Item => ({ kind: "chat", thread });
const terminal: Item = { kind: "terminal", id: "a1", folder: "/work/desk" };
const leaf = (id: string, ...tabs: Item[]) => ({ type: "leaf" as const, id, tabs, active: 0 });

// A chat's pane above a terminal's pane, the terminal's focused.
function chatAboveTerminal(): Layout {
  const root = { type: "split" as const, id: "s", direction: "column" as const, ratio: 0.65, first: leaf("c", chat("t1")), second: leaf("x", terminal) };
  return { root, main: "c", focused: "x" };
}

test("a terminal tab shows its folder and its panel comes from the terminal package", () => {
  saved.set("desk.panes", JSON.stringify(chatAboveTerminal()));
  const html = renderToStaticMarkup(<App store={storeWithChat("t1")} />);
  expect(html).toContain(">&gt;_ desk</button>");
  expect(html).toContain('aria-label="Close terminal desk"');
  expect(html).toContain("shell a1 in /work/desk");
  expect(html).toContain("Title t1");
});
