// The brand link from a page returns to the pane layout as it was left:
// both panes and the focused chat, with nothing opened or closed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { openBeside, openThread, EMPTY_LAYOUT } from "../../src/web/packages/panes/layout.ts";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const saved = new Map<string, string>();
const realFetch = globalThis.fetch;

beforeEach(() => {
  saved.clear();
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(match: (node: any) => boolean, at: any): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(match, child);
    if (found) return found;
  }
}

test("from Settings, desk home shows both panes again with the same chat in focus", async () => {
  const store = createStore();
  for (const thread of ["t1", "t2"]) {
    const data = { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" };
    store.apply({ type: "event", event: { id: thread, origin: "n", originSeq: 1, thread, type: "thread.created", v: 1, at: thread, epoch: 0, data, cursor: thread === "t1" ? 1 : 2 } });
  }
  store.apply({ type: "synced", cursor: 2 });
  saved.set("desk.panes", JSON.stringify(openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2")));

  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    const paneCount = () => {
      let count = 0;
      const walk = (node: any) => {
        if (node.tagName === "section" && node.attributes["data-pane"] !== undefined) count += 1;
        node.childNodes?.forEach(walk);
      };
      walk(dom.container);
      return count;
    };
    const goTo = (hash: string) =>
      act(async () => {
        location.hash = hash;
        window.dispatchEvent(new Event("hashchange"));
      });

    await act(async () => root.render(<App store={store} />));
    const before = location.hash;
    expect(paneCount()).toBe(2);

    await goTo("#settings");
    expect(paneCount()).toBe(0);

    const brand = find((node) => node.tagName === "a" && node.attributes["aria-label"] === "desk home", dom.container);
    await act(async () => reactProps(brand).onClick({ preventDefault() {} }));
    await goTo(location.hash);
    expect(paneCount()).toBe(2);
    expect(location.hash).toBe(before);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});
