import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { closeThread, EMPTY_LAYOUT, leaves, openBeside, openThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { createStore, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function created(thread: string): StoredEvent {
  cursor += 1;
  const data = { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" };
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type: "thread.created", v: 1, at: `${cursor}`, epoch: 0, data, cursor };
}

const saved = new Map<string, string>();
const posted: string[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  saved.clear();
  posted.length = 0;
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posted.push(`${init?.method ?? "GET"} ${url}`);
    return new Response("{}", { status: url === "/api/status" ? 500 : 200 });
  }) as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

function find(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (match(node)) found.push(node);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}
const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
const closeButtons = (root: any) => find(root, (node) => node.attributes?.class === "tab-close");
const tabOf = (root: any, thread: string) => find(root, (node) => node.attributes?.draggable !== undefined && node.textContent.includes(`Title ${thread}`))[0];
const sections = (root: any) => find(root, (node) => node.tagName === "section");
const savedLayout = (): Layout => JSON.parse(saved.get("desk.panes")!);

// Renders the saved layout in the fake DOM and records what gets focus. The
// fake document learns the one selector the shell uses to find a composer.
async function mounted(threads: string[], layout: Layout, check: (container: any, focused: () => any) => Promise<void>) {
  const store: Store = createStore();
  for (const thread of threads) store.apply({ type: "event", event: created(thread) });
  saved.set("desk.panes", JSON.stringify(layout));
  const dom = installDom();
  let focused: any = null;
  const elementProto = Object.getPrototypeOf(dom.container);
  const realFocus = elementProto.focus;
  elementProto.focus = function () {
    focused = this;
  };
  (document as any).querySelector = (selector: string) => {
    const pane = selector.match(/data-pane="([^"]*)"/)?.[1];
    const [section] = find(dom.container, (node) => node.attributes?.["data-pane"] === pane);
    return section ? find(section, (node) => node.tagName === "textarea")[0] : null;
  };
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await check(dom.container, () => focused);
    await act(async () => root.unmount());
  } finally {
    elementProto.focus = realFocus;
    dom.uninstall();
  }
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));

test("closing the focused pane's last tab moves focus to the pane beside it, not the first pane", () => {
  const three = openBeside(openBeside(openThread(EMPTY_LAYOUT, "a"), "b"), "c"); // row(a | row(b | c)), c focused
  const ids = leaves(three.root).map((leaf) => leaf.id);
  expect(closeThread(three, "c").focused).toBe(ids[1]!);
  const bFocused = { ...three, focused: ids[1]! };
  expect(closeThread(bFocused, "b").focused).toBe(ids[2]!);
  expect(closeThread(three, "a").focused).toBe(ids[2]!);
});

test("every tab has a × named for its chat; it closes only the view, and the chat stays in the sidebar", async () => {
  await mounted(["t1", "t2"], openThread(openThread(EMPTY_LAYOUT, "t1"), "t2"), async (container) => {
    const buttons = closeButtons(container);
    expect(buttons.map((button) => button.attributes["aria-label"])).toEqual(["Close Title t1", "Close Title t2"]);
    expect(buttons[0].attributes.title).toContain("keeps running");
    expect(buttons[0].attributes.tabindex).toBeUndefined();
    await act(async () => reactProps(buttons[0]).onClick({}));
    expect(closeButtons(container).map((button) => button.attributes["aria-label"])).toEqual(["Close Title t2"]);
    const sidebarLinks = find(container, (node) => node.tagName === "a" && node.textContent === "Title t1");
    expect(sidebarLinks.length).toBe(1);
  });
  // The YOLO picker reads each shown chat's folder check with a GET; closing a tab sends nothing else about a chat.
  expect(posted.filter((request) => request.includes("/api/threads/") && !request.startsWith("GET "))).toEqual([]);
});

test("a middle click on a tab closes it; a right click doesn't", async () => {
  await mounted(["t1", "t2"], openThread(openThread(EMPTY_LAYOUT, "t1"), "t2"), async (container) => {
    await act(async () => reactProps(tabOf(container, "t1")).onAuxClick({ button: 2 }));
    expect(closeButtons(container).length).toBe(2);
    await act(async () => reactProps(tabOf(container, "t1")).onAuxClick({ button: 1 }));
    expect(closeButtons(container).map((button) => button.attributes["aria-label"])).toEqual(["Close Title t2"]);
  });
});

test("closing a pane's last tab removes the pane, and the caret moves to the neighbour's composer", async () => {
  const layout = openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2"); // row(t1 | t2), t2 focused
  const left = leaves(layout.root)[0]!.id;
  await mounted(["t1", "t2"], layout, async (container, focused) => {
    expect(sections(container).length).toBe(2);
    await act(async () => reactProps(tabOf(container, "t2")).onAuxClick({ button: 1 }));
    await settle();
    expect(sections(container).length).toBe(1);
    expect(savedLayout().focused).toBe(left);
    const [leftSection] = find(container, (node) => node.attributes?.["data-pane"] === left);
    expect(focused()).toBe(find(leftSection, (node) => node.tagName === "textarea")[0]);
  });
});

// UAT1-6: the card's Deny takes the caret as the chat shows; closing a tab must not take it back.
test("closing a tab leaves the caret where the shown chat put it in the pane, and otherwise goes to the message box", async () => {
  const layout = openThread(openThread(openThread(EMPTY_LAYOUT, "t1"), "t2"), "t3");
  await mounted(["t1", "t2", "t3"], layout, async (container) => {
    // The shell's call comes from a timer; the message box's autoFocus comes from React mounting it, and isn't counted.
    const shellFocusedBox: any[] = [];
    Object.getPrototypeOf(container).focus = function () {
      if (this.tagName === "textarea" && !new Error().stack!.includes("commitMount")) shellFocusedBox.push(this);
    };
    const tabStrip = find(container, (node) => node.attributes?.role === "tablist")[0];
    (document as any).activeElement = tabStrip;
    await act(async () => reactProps(closeButtons(container)[2]).onClick({}));
    await settle();
    expect(shellFocusedBox.length).toBe(0);
    (document as any).activeElement = container;
    await act(async () => reactProps(closeButtons(container)[1]).onClick({}));
    await settle();
    expect(shellFocusedBox.length).toBe(1);
  });
});

// A timer that focused later could fire after its page had gone: in CI, after
// a test had taken its fake page down, which failed the run. So timers are
// held here, and the caret must still land before each click's act ends.
test("closing a tab, minimizing a pane and restoring it move the caret with no timer left behind", async () => {
  const layout = openBeside(openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2"), "t3"); // row(t1 | t2 | t3), t3 focused
  const [first, second] = leaves(layout.root).map((leaf) => leaf.id);
  const realSetTimeout = globalThis.setTimeout;
  await mounted(["t1", "t2", "t3"], layout, async (container, focused) => {
    const section = (pane: string) => find(container, (node) => node.attributes?.["data-pane"] === pane)[0];
    const textareaOf = (pane: string) => find(section(pane), (node) => node.tagName === "textarea")[0];
    const labelled = (root: any, label: string) => find(root, (node) => node.attributes?.["aria-label"] === label)[0];
    (globalThis as any).setTimeout = () => 0;
    try {
      await act(async () => reactProps(closeButtons(container)[2]).onClick({}));
      expect(focused()).toBe(textareaOf(second!));
      await act(async () => reactProps(labelled(section(second!), "Minimize pane")).onClick());
      expect(savedLayout().focused).toBe(first!);
      expect(focused()).toBe(textareaOf(first!));
      await act(async () => reactProps(labelled(container, "Restore Title t2")).onClick());
      expect(focused()).toBe(textareaOf(second!));
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });
});

// Hidden or display-none buttons drop out of the Tab order, so the × only fades.
test("the × always shows on the active tab, on hover or keyboard focus on the others, and is never hidden", async () => {
  const css = await Bun.file(new URL("../../src/web/packages/panes/tab-close.css", import.meta.url)).text();
  expect(css).toMatch(/\.tab > \.tab-close \{[^}]*opacity: 0;/);
  expect(css).toContain(".tab.active > .tab-close, .tab:hover > .tab-close, .tab > .tab-close:focus-visible { opacity: 1; }");
  expect(css).not.toMatch(/display: none|visibility: hidden/);
});
