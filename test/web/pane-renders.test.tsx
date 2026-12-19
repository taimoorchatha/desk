// Each pane hears only its own thread: a busy thread in one pane doesn't
// re-render the other panes, and its own tab still follows it.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { chatView } from "../../src/web/packages/chat-view/index.ts";
import { openBeside, openThread, EMPTY_LAYOUT } from "../../src/web/packages/panes/layout.ts";
import { definePackage, register, unregister, type ChatPanelProps } from "../../src/web/slots.tsx";
import { createStore, DEFAULT_TITLE, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

const apply = (store: Store, thread: string, type: string, data: unknown) => store.apply({ type: "event", event: event(thread, type, data) });

// A chat that only counts its renders. It subscribes to nothing, so it renders
// again only when its pane does.
const renders = new Map<string, number>();
function CountingChat({ thread }: ChatPanelProps) {
  renders.set(thread, (renders.get(thread) ?? 0) + 1);
  return <p>chat {thread}</p>;
}
const counting = definePackage({ id: "counting-chat", slots: { panel: { kind: "chat", render: CountingChat } } });

beforeAll(() => {
  unregister(chatView.id);
  register(counting);
});
afterAll(() => {
  unregister(counting.id);
  register(chatView);
});

const saved = new Map<string, string>();
const realFetch = globalThis.fetch;
beforeEach(() => {
  saved.clear();
  renders.clear();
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

// Three panes side by side, t1 to t3, after the first replay.
function threePanes(title = "Title"): Store {
  const store = createStore();
  for (const thread of ["t1", "t2", "t3"]) apply(store, thread, "thread.created", { title, model: "m", effort: "medium", system: "s" });
  store.apply({ type: "synced", cursor });
  saved.set("desk.panes", JSON.stringify(openBeside(openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2"), "t3")));
  return store;
}

async function mounted(store: Store, check: (container: any) => Promise<void>) {
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

// Each tab's text, with "*" after it while its running dot shows.
function tabs(root: any): string[] {
  const found: string[] = [];
  const walk = (node: any) => {
    const isTab = node.attributes?.class === "tab" || node.attributes?.class === "tab active";
    if (isTab) {
      const dot = node.childNodes.some((child: any) => child.attributes?.class === "running");
      found.push(node.childNodes[0].textContent + (dot ? "*" : ""));
    }
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}

test("500 events in one pane's thread re-render neither of the other panes", async () => {
  const store = threePanes();
  await mounted(store, async () => {
    renders.clear();
    // One act per event, as each animation frame would render once.
    await act(async () => apply(store, "t1", "execution.started", { executionId: "x" }));
    for (let i = 0; i < 498; i++) await act(async () => apply(store, "t1", "msg.user", { text: `turn ${i}`, clientId: `c${i}` }));
    await act(async () => apply(store, "t1", "execution.ended", { executionId: "x", outcome: "done" }));
    expect(renders.get("t2") ?? 0).toBe(0);
    expect(renders.get("t3") ?? 0).toBe(0);
  });
});

test("a tab's label and running dot follow its own thread", async () => {
  const store = threePanes(DEFAULT_TITLE);
  await mounted(store, async (container) => {
    expect(tabs(container)).toEqual([DEFAULT_TITLE, DEFAULT_TITLE, DEFAULT_TITLE]);
    await act(async () => apply(store, "t1", "msg.user", { text: "Plan my week", clientId: "c1" }));
    await act(async () => apply(store, "t2", "msg.user", { text: "Fix the bug", clientId: "c2" }));
    expect(tabs(container)).toEqual(["Plan my week", "Fix the bug", DEFAULT_TITLE]);
    await act(async () => apply(store, "t3", "execution.started", { executionId: "x" }));
    expect(tabs(container)).toEqual(["Plan my week", "Fix the bug", `${DEFAULT_TITLE}*`]);
    await act(async () => apply(store, "t3", "thread.renamed", { title: "Renamed" }));
    await act(async () => apply(store, "t3", "execution.ended", { executionId: "x", outcome: "done" }));
    expect(tabs(container)).toEqual(["Plan my week", "Fix the bug", "Renamed"]);
  });
});
