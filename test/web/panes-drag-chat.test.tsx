// A chat dragged from the sidebar lands in the panes like a dragged tab.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { THREAD_DRAG_TYPE } from "../../src/web/drag.ts";
import { EMPTY_LAYOUT, openAt, openBeside, openThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { ThreadRow } from "../../src/web/packages/threads/thread-row.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function created(thread: string): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  const data = { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" };
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type: "thread.created", v: 1, at, epoch: 0, data, cursor };
}

const saved = new Map<string, string>();
const realFetch = globalThis.fetch;
beforeEach(() => {
  saved.clear();
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  (globalThis as any).history = { replaceState() {} };
  globalThis.fetch = (async (url: string) => new Response("{}", { status: url === "/api/status" ? 500 : 200 })) as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).history;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

const save = (layout: Layout) => saved.set("desk.panes", JSON.stringify(layout));
const draw = (pane: any): string =>
  pane.type === "leaf" ? pane.tabs.map((tab: any) => tab.thread).join(",") : `${pane.direction}(${draw(pane.first)} | ${draw(pane.second)})`;
const shape = () => draw(JSON.parse(saved.get("desk.panes")!).root);

function storeWith(...threads: string[]): Store {
  const store = createStore();
  for (const thread of threads) store.apply({ type: "event", event: created(thread) });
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

function propsOf(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (match(node)) found.push(node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!]);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}

// A drag carrying only `type`, over a pane 400 by 400 pixels.
function dragEvent(type: string, payload: string, clientX = 200, clientY = 200) {
  const box = { left: 0, top: 0, width: 400, height: 400 };
  const dataTransfer = { types: [type], getData: (asked: string) => (asked === type ? payload : "") };
  const calls = { prevented: 0 };
  return { dataTransfer, clientX, clientY, calls, currentTarget: { getBoundingClientRect: () => box }, preventDefault: () => calls.prevented++, stopPropagation() {} };
}

const chatDrag = (thread: string, x?: number, y?: number) => dragEvent(THREAD_DRAG_TYPE, thread, x, y);
const tabDrag = (thread: string, x?: number, y?: number) => dragEvent("application/x-desk-tab", thread, x, y);

const sectionOf = (container: any, title: string) =>
  propsOf(container, (node) => node.tagName === "section" && node.textContent.includes(`Title ${title}`))[0];

async function dropOn(section: any, event: ReturnType<typeof dragEvent>) {
  await act(async () => section.onDragOver(event));
  await act(async () => section.onDrop(event));
}

test("a chat dropped on a pane's edge opens in a new pane on that side", async () => {
  const store = storeWith("t1", "t2", "t3", "t4");
  save(openThread(EMPTY_LAYOUT, "t1"));
  await mounted(store, async (container) => {
    await dropOn(sectionOf(container, "t1"), chatDrag("t2", 390, 200));
    expect(shape()).toBe("row(t1 | t2)");
    await dropOn(sectionOf(container, "t1"), chatDrag("t3", 10, 200));
    expect(shape()).toBe("row(row(t3 | t1) | t2)");
    await dropOn(sectionOf(container, "t2"), chatDrag("t4", 200, 10));
    expect(shape()).toBe("row(row(t3 | t1) | column(t4 | t2))");
  });
});

test("a chat dropped in a pane's middle, or on its tab row, opens as a tab there", async () => {
  const store = storeWith("t1", "t2", "t3");
  save(openThread(EMPTY_LAYOUT, "t1"));
  await mounted(store, async (container) => {
    await dropOn(sectionOf(container, "t1"), chatDrag("t2"));
    expect(shape()).toBe("t1,t2");
    const [tabRow] = propsOf(container, (node) => node.attributes?.role === "tablist");
    await dropOn(tabRow, chatDrag("t3"));
    expect(shape()).toBe("t1,t2,t3");
  });
});

test("a second drop of an open chat focuses its tab and opens no copy", async () => {
  const store = storeWith("t1", "t2");
  save(openThread(openThread(EMPTY_LAYOUT, "t1"), "t2"));
  await mounted(store, async (container) => {
    await dropOn(sectionOf(container, "t1"), chatDrag("t1"));
    expect(shape()).toBe("t1,t2");
    expect(JSON.parse(saved.get("desk.panes")!).root.active).toBe(0);
  });
});

test("a chat that is open in another pane moves to the pane it is dropped on", async () => {
  const store = storeWith("t1", "t2");
  save(openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2"));
  await mounted(store, async (container) => {
    await dropOn(sectionOf(container, "t1"), chatDrag("t2"));
    expect(shape()).toBe("t1,t2");
  });
});

test("with no pane open, a dropped chat opens in the first one", async () => {
  const store = storeWith("t1");
  await mounted(store, async (container) => {
    const [main] = propsOf(container, (node) => node.tagName === "main");
    const event = chatDrag("t1");
    await act(async () => main.onDragOver(event));
    expect(event.calls.prevented).toBe(1);
    await act(async () => main.onDrop(event));
    expect(shape()).toBe("t1");
  });
});

test("a dragged tab still splits and moves as before, and a stranger's drag is ignored", async () => {
  const store = storeWith("t1", "t2");
  save(openThread(openThread(EMPTY_LAYOUT, "t1"), "t2"));
  await mounted(store, async (container) => {
    await dropOn(sectionOf(container, "t1"), tabDrag("t2", 200, 390));
    expect(shape()).toBe("column(t1 | t2)");
    const stranger = dragEvent("text/plain", "t1", 390, 200);
    await act(async () => sectionOf(container, "t1").onDragOver(stranger));
    expect(stranger.calls.prevented).toBe(0);
  });
});

test("a dropped id that is not a known chat opens nothing", async () => {
  const store = storeWith("t1");
  save(openThread(EMPTY_LAYOUT, "t1"));
  await mounted(store, async (container) => {
    const stranger = "../../etc/passwd<img src=x onerror=alert(1)>";
    await dropOn(sectionOf(container, "t1"), chatDrag(stranger, 390, 200));
    await dropOn(sectionOf(container, "t1"), chatDrag("ghost"));
    const [tabRow] = propsOf(container, (node) => node.attributes?.role === "tablist");
    await dropOn(tabRow, chatDrag("ghost"));
    expect(shape()).toBe("t1");
  });
});

test("a dropped id that is not a known chat opens no pane on the empty page", async () => {
  const store = storeWith("t1");
  await mounted(store, async (container) => {
    const [main] = propsOf(container, (node) => node.tagName === "main");
    await act(async () => main.onDrop(chatDrag("ghost")));
    expect(JSON.parse(saved.get("desk.panes") ?? '{"root":null}').root).toBeNull();
  });
});

test("openAt on a pane that is gone opens the chat as openThread does", () => {
  const layout = openThread(EMPTY_LAYOUT, "t1");
  expect(draw(openAt(layout, "t2", "nope", "left").root)).toBe(draw(openThread(layout, "t2").root));
});

test("a sidebar row drags the id its click would open, and still clicks", async () => {
  const store = storeWith("t1");
  const thread = store.get().threads.get("t1")!;
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    const clicks: string[] = [];
    const row = (openIdOf?: (chat: string) => string) => (
      <StoreContext.Provider value={store}>
        <ThreadRow store={store} thread={thread} active={false} onThreadClick={(id) => clicks.push(id)} openIdOf={openIdOf} />
      </StoreContext.Provider>
    );
    const link = () => propsOf(dom.container, (node) => node.tagName === "a")[0];
    await act(async () => root.render(row()));
    const carried: Record<string, string> = {};
    const start = { dataTransfer: { setData: (type: string, value: string) => (carried[type] = value) } };
    link().onDragStart(start);
    expect(carried).toEqual({ [THREAD_DRAG_TYPE]: "t1" });
    link().onClick({});
    expect(clicks).toEqual(["t1"]);

    await act(async () => root.render(row(() => "t1-branch")));
    link().onDragStart(start);
    expect(carried[THREAD_DRAG_TYPE]).toBe("t1-branch");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});
