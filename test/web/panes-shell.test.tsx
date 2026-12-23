import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { openBeside, openThread, EMPTY_LAYOUT, type Layout } from "../../src/web/packages/panes/layout.ts";
import { connectLive } from "../../src/web/socket.ts";
import { createStore, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

function created(thread: string): StoredEvent {
  return event(thread, "thread.created", { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" });
}

// A localStorage holding what the pane shell last saved, and a fetch that
// records each request (the status check fails, so no banner shows).
const saved = new Map<string, string>();
const posted: string[] = [];
const realFetch = globalThis.fetch;
let narrow = false;
beforeEach(() => {
  saved.clear();
  posted.length = 0;
  narrow = false;
  (globalThis as any).matchMedia = () => ({ matches: narrow, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  globalThis.fetch = (async (url: string) => {
    posted.push(url);
    return new Response("{}", { status: url === "/api/status" ? 500 : 200 });
  }) as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

// Renders in the fake DOM, so effects run, then hands the container to `check`.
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

function save(layout: Layout) {
  saved.set("desk.panes", JSON.stringify(layout));
}

const sideBySide = () => openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2");

test("a reload brings back the saved panes and tabs, and the URL's chat opens in them", () => {
  const store = createStore();
  for (const thread of ["t1", "t2", "t3"]) store.apply({ type: "event", event: created(thread) });
  save(sideBySide());
  location.hash = "#t-t3";
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html.match(/<section data-pane="[^"]+" class="pane/g)?.length).toBe(2);
  // t3 opened as a tab of the main pane, beside t1; t2 keeps its own pane.
  const tabs = [...html.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((match) => match[1]);
  expect(tabs).toEqual(["Title t1", "Title t3", "Title t2"]);
});

// A stand-in browser WebSocket that only records itself.
class FakeSocket {
  static all: FakeSocket[] = [];
  onmessage?: (message: { data: string }) => void;
  constructor() {
    FakeSocket.all.push(this);
  }
  send() {}
  close() {}
}

function runningPanes(): { store: Store; sockets: number } {
  const realWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  FakeSocket.all = [];
  const store = createStore();
  const live = connectLive("ws://x/api/live", store);
  const deliver = (frame: unknown) => FakeSocket.all[0]!.onmessage?.({ data: JSON.stringify(frame) });
  for (const thread of ["t1", "t2"]) {
    deliver({ type: "event", event: created(thread) });
    deliver({ type: "event", event: event(thread, "execution.started", { executionId: `x-${thread}` }) });
    deliver({ type: "live.text", thread, executionId: `x-${thread}`, delta: `streaming in ${thread}` });
  }
  live.close();
  globalThis.WebSocket = realWebSocket;
  save(sideBySide());
  return { store, sockets: FakeSocket.all.length };
}

test("two panes stream two threads at once over one socket", () => {
  const { store, sockets } = runningPanes();
  const html = renderToStaticMarkup(<App store={store} />);
  expect(sockets).toBe(1);
  expect(html).toContain("streaming in t1");
  expect(html).toContain("streaming in t2");
  expect(html.match(/>Stop<\/button>/g)?.length).toBe(2);
});

// Finds an element by its text and calls the click handler React gave it.
function click(root: any, text: string, nth = 0) {
  const found: any[] = [];
  const walk = (node: any) => {
    if (node.tagName === "button" && node.textContent === text) found.push(node);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  const props = Object.keys(found[nth]).find((key) => key.startsWith("__reactProps"))!;
  found[nth][props].onClick({ preventDefault() {} });
}

test("Stop in one pane stops only that pane's thread", async () => {
  const { store } = runningPanes();
  await mounted(store, async (container) => {
    await act(async () => click(container, "Stop", 1));
  });
  expect(posted.filter((url) => url.endsWith("/stop"))).toEqual(["/api/threads/t2/stop"]);
});

test("once the log has replayed, tabs of threads that no longer exist are dropped", async () => {
  const store = createStore();
  store.apply({ type: "event", event: created("t1") });
  save(openThread(openThread(EMPTY_LAYOUT, "t1"), "gone"));
  await mounted(store, async () => {
    expect(saved.get("desk.panes")).toContain("gone");
    await act(async () => store.apply({ type: "synced", cursor: 1 }));
    expect(saved.get("desk.panes")).not.toContain("gone");
  });
});

test("on a narrow screen the panes show as one pane of tabs, and the saved tree is kept", async () => {
  const store = createStore();
  for (const thread of ["t1", "t2"]) store.apply({ type: "event", event: created(thread) });
  save(sideBySide());
  narrow = true;
  // Layout: Panes keeps the collapse; Automatic shows the list there (docs/spec/mobile.md).
  saved.set("desk.layout.mode", "panes");
  await mounted(store, async (container) => {
    const tabs: string[] = [];
    let panes = 0;
    // The other panes stay mounted but hidden, so only what shows is counted.
    const walk = (node: any) => {
      if (node.style?.display === "none") return;
      if (node.attributes?.role === "tab") tabs.push(node.textContent);
      if (node.tagName === "section") panes += 1;
      node.childNodes?.forEach(walk);
    };
    walk(container);
    expect(tabs).toEqual(["Title t1", "Title t2"]);
    expect(panes).toBe(1);
  });
  expect(JSON.parse(saved.get("desk.panes")!).root.type).toBe("split");
});

// Finds the elements `match` picks and returns the props React gave each.
function propsOf(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (match(node)) found.push(node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!]);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}

function dragEvent(thread: string, clientX: number, clientY: number) {
  const box = { left: 0, top: 0, width: 400, height: 400 };
  const dataTransfer = { types: ["application/x-desk-tab"], getData: () => thread };
  return { dataTransfer, clientX, clientY, currentTarget: { getBoundingClientRect: () => box }, preventDefault() {}, stopPropagation() {} };
}

test("dragging a tab onto a pane's bottom edge splits it down, and onto another pane's middle moves it there", async () => {
  const store = createStore();
  for (const thread of ["t1", "t2", "t3"]) store.apply({ type: "event", event: created(thread) });
  save(openBeside(openThread(openThread(EMPTY_LAYOUT, "t1"), "t2"), "t3")); // row(t1,t2 | t3)
  // The saved tree as text: a pane's threads, or row(...) and column(...) for splits.
  const draw = (pane: any): string =>
    pane.type === "leaf" ? pane.tabs.map((tab: any) => tab.thread).join(",") : `${pane.direction}(${draw(pane.first)} | ${draw(pane.second)})`;
  const shape = () => draw(JSON.parse(saved.get("desk.panes")!).root);
  await mounted(store, async (container) => {
    const drop = async (onto: string, thread: string, x: number, y: number) => {
      const [section] = propsOf(container, (node) => node.tagName === "section" && node.textContent.includes(`Title ${onto}`));
      await act(async () => section.onDragOver(dragEvent(thread, x, y)));
      await act(async () => section.onDrop(dragEvent(thread, x, y)));
    };
    await drop("t1", "t2", 200, 390);
    expect(shape()).toBe("row(column(t1 | t2) | t3)");
    await drop("t3", "t2", 200, 200);
    expect(shape()).toBe("row(t1 | t3,t2)");
  });
});

test("dragging the divider resizes the split", async () => {
  const store = createStore();
  for (const thread of ["t1", "t2"]) store.apply({ type: "event", event: created(thread) });
  save(sideBySide());
  await mounted(store, async (container) => {
    const [divider] = propsOf(container, (node) => node.attributes?.class === "divider row");
    const parentElement = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 500 }) };
    divider.onPointerDown({ preventDefault() {}, currentTarget: { parentElement } });
    await act(async () => window.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 300, clientY: 0 })));
    window.dispatchEvent(new Event("pointerup"));
  });
  expect(JSON.parse(saved.get("desk.panes")!).root.ratio).toBe(0.3);
});

const textareaIn = (root: any, pane: string): any => {
  let found: any = null;
  const walk = (node: any, inPane: boolean) => {
    const here = inPane || node.attributes?.["data-pane"] === pane;
    if (here && node.tagName === "textarea") found ??= node;
    node.childNodes?.forEach((child: any) => walk(child, here));
  };
  walk(root, false);
  return found;
};
const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
const typeInto = (node: any, value: string) => act(async () => reactProps(node).onChange({ target: { value } }));

test("a draft survives the tree changing around its pane: Cmd-clicking another thread, then closing it", async () => {
  const store = createStore();
  for (const thread of ["t1", "t2"]) store.apply({ type: "event", event: created(thread) });
  const one = openThread(EMPTY_LAYOUT, "t1");
  save(one);
  await mounted(store, async (container) => {
    await typeInto(textareaIn(container, one.focused), "half-written message");
    const [link] = propsOf(container, (node) => node.tagName === "a" && node.textContent === "Title t2");
    await act(async () => link.onClick({ metaKey: true, ctrlKey: false, preventDefault() {} }));
    expect(propsOf(container, (node) => node.tagName === "section").length).toBe(2);
    expect(textareaIn(container, one.focused).value).toBe("half-written message");
    // Closing puts the caret in the next pane's message box, which the fake DOM can't find.
    (document as any).querySelector = () => null;
    await act(async () => click(container, "Close", 1));
    expect(propsOf(container, (node) => node.tagName === "section").length).toBe(1);
    expect(textareaIn(container, one.focused).value).toBe("half-written message");
  });
});

test("drafts in every pane survive crossing the narrow-screen width both ways", async () => {
  const store = createStore();
  for (const thread of ["t1", "t2"]) store.apply({ type: "event", event: created(thread) });
  const layout = sideBySide();
  const [left, right] = [(layout.root as any).first.id, (layout.root as any).second.id];
  save(layout);
  saved.set("desk.layout.mode", "panes");
  const listeners: (() => void)[] = [];
  (globalThis as any).matchMedia = () => ({ get matches() { return narrow; }, addEventListener: (_: string, on: () => void) => listeners.push(on), removeEventListener() {} });
  const resizeTo = (isNarrow: boolean) => act(async () => { narrow = isNarrow; listeners.forEach((on) => on()); });
  await mounted(store, async (container) => {
    await typeInto(textareaIn(container, left), "left draft");
    await typeInto(textareaIn(container, right), "right draft");
    await resizeTo(true);
    await resizeTo(false);
    expect(textareaIn(container, left).value).toBe("left draft");
    expect(textareaIn(container, right).value).toBe("right draft");
  });
});

test("on reload the caret lands in the saved focused pane, not the last one drawn", async () => {
  const store = createStore();
  for (const thread of ["t1", "t2"]) store.apply({ type: "event", event: created(thread) });
  const layout = sideBySide();
  const left = (layout.root as any).first.id;
  save({ ...layout, focused: left });
  const elementProto = Object.getPrototypeOf(installDom().container);
  const realFocus = elementProto.focus;
  let focused: any = null;
  elementProto.focus = function () {
    focused = this;
  };
  try {
    await mounted(store, async (container) => {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
      expect(focused).toBe(textareaIn(container, left));
    });
  } finally {
    elementProto.focus = realFocus;
  }
});

test("focus moving into a pane, by Tab or a click, makes it the focused pane", async () => {
  const store = createStore();
  for (const thread of ["t1", "t2"]) store.apply({ type: "event", event: created(thread) });
  const layout = sideBySide();
  const left = (layout.root as any).first.id;
  save(layout);
  await mounted(store, async (container) => {
    const [section] = propsOf(container, (node) => node.attributes?.["data-pane"] === left);
    await act(async () => section.onFocus({}));
  });
  expect(JSON.parse(saved.get("desk.panes")!).focused).toBe(left);
});

// The menu is position: fixed, so it doesn't follow the tab strip's scroll.
// When it opens it is placed under the ⋯ by hand, kept inside the window.
test("the tab menu opens under its ⋯, and is pulled back inside the window at the right and bottom edges", async () => {
  const store = createStore();
  store.apply({ type: "event", event: created("t1") });
  save(openThread(EMPTY_LAYOUT, "t1"));
  const globals = globalThis as any;
  await mounted(store, async (container) => {
    const details = findTag(container, "details");
    const [summary, menu] = details.childNodes;
    menu.getBoundingClientRect = () => ({ width: 130, height: 90 });
    const openAt = (left: number, top: number, innerWidth: number, innerHeight: number) => {
      summary.getBoundingClientRect = () => ({ left, top, bottom: top + 20 });
      Object.assign(globals, { innerWidth, innerHeight });
      details.open = true;
      reactProps(details).onToggle({ currentTarget: details });
      return [menu.style.left, menu.style.top];
    };
    expect(openAt(100, 20, 1400, 800)).toEqual(["100px", "40px"]);
    // The strip scrolled so the ⋯ sits at the window's right edge, in a short pane at the bottom.
    expect(openAt(1371, 380, 1400, 405)).toEqual(["1270px", "290px"]);
  });
  delete globals.innerWidth;
  delete globals.innerHeight;
});

function findTag(root: any, tag: string): any {
  if (root.tagName === tag) return root;
  for (const child of root.childNodes ?? []) {
    const found = findTag(child, tag);
    if (found) return found;
  }
  return null;
}

// #107: a screen reader hears which pane is focused.
test("with several panes each is a region named by its place, the focused one says so, and a live region names it", () => {
  const store = createStore();
  for (const thread of ["t1", "t2", "t3"]) store.apply({ type: "event", event: created(thread) });
  save(openBeside(sideBySide(), "t3"));
  const html = renderToStaticMarkup(<App store={store} />);
  const names = [...html.matchAll(/<section[^>]*role="region" aria-label="([^"]+)"/g)].map((match) => match[1]);
  expect(names).toEqual(["Pane 1 of 3", "Pane 2 of 3", "Pane 3 of 3, focused"]);
  expect(html).toContain('<div class="pane-announcer" role="status">Pane 3 of 3 focused: Title t3</div>');
});

test("one pane is no region and the live region says nothing", () => {
  const store = createStore();
  store.apply({ type: "event", event: created("t1") });
  save(openThread(EMPTY_LAYOUT, "t1"));
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).not.toContain('role="region"');
  expect(html).toContain('<div class="pane-announcer" role="status"></div>');
});
