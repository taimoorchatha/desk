// Hiding the thread list: a hide button, a show button with a dot for a chat
// that waits on the owner, the command and Mod+B, and the choice kept per browser.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { act } from "react";
import { onKeyDown } from "../../src/web/keys.ts";
import "../../src/web/packages/index.ts";
import { searchCommand } from "../../src/web/packages/threads/search.tsx";
import { isSidebarHidden, setSidebarHidden, sidebarCommand } from "../../src/web/packages/threads/sidebar-hide.tsx";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { commandById } from "../../src/web/keys.ts";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { markSeen } from "../../src/web/packages/children/finished.tsx";
import { answered, asked, childOf, created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
let saved: Map<string, string>;
let dom: ReturnType<typeof installDom>;
let root: any;
let focused: string[];
let store: Store;

beforeEach(async () => {
  saved = new Map();
  focused = [];
  (globalThis as any).location = { hash: "#t-a", pathname: "/", search: "" };
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  globalThis.fetch = (async () => Response.json([])) as any;
  store = createStore();
  store.apply({ type: "event", event: created("a", "Plan the trip") });
  store.apply({ type: "event", event: created("b", "Book flights", childOf("a")) });
  store.apply({ type: "synced", cursor: store.get().cursor });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  dom.uninstall();
  delete (globalThis as any).localStorage;
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
});

async function mount(active: string | null = null) {
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  // The fake page can't look elements up, so a focus request is recorded by its selector.
  (globalThis as any).document.querySelector = (selector: string) => ({ focus: () => focused.push(selector) });
  await act(async () => root.render(
      <StoreContext.Provider value={store}>
        <Sidebar store={store} active={active} defaultWorkspace="/home/me" version="" />
      </StoreContext.Provider>,
    ));
}
const control = (label: string) => find(dom.container, (node) => node.attributes?.["data-sidebar-control"] === label);
const list = () => find(dom.container, (node) => node.tagName === "a" && node.attributes.href === "#t-a");
const press = (code: string, target: unknown = null) => {
  const e = { code, metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, target, isComposing: false, defaultPrevented: false, preventDefault() {} };
  return act(async () => onKeyDown(e as any, store, false));
};

test("the hide button takes the list away and leaves a show button, and the choice is remembered", async () => {
  await mount();
  expect(list()).toBeDefined();
  expect(reactProps(control("Hide sidebar"))["aria-expanded"]).toBe(true);
  await act(async () => reactProps(control("Hide sidebar")).onClick());
  expect(list()).toBeUndefined();
  expect(saved.get("desk.sidebar")).toBe("hidden");
  expect(focused).toEqual(['[data-sidebar-control="Show sidebar"]']);
  const show = reactProps(control("Show sidebar"));
  expect(show["aria-expanded"]).toBe(false);
  expect(show["aria-label"]).toBe("Show sidebar");
  await act(async () => show.onClick());
  expect(list()).toBeDefined();
  expect(saved.get("desk.sidebar")).toBe("shown");
});

// A timer that focused later could fire after its page had gone: in a test,
// after the fake page was taken down, which failed the run on Linux.
test("each button moves the focus as it is clicked, leaving no timer behind", async () => {
  await mount();
  // Focus finds only a control already on the page.
  (globalThis as any).document.querySelector = (selector: string) => {
    const label = /"(.+)"/.exec(selector)![1]!;
    return control(label) ? { focus: () => focused.push(selector) } : null;
  };
  await act(async () => {
    reactProps(control("Hide sidebar")).onClick();
    expect(focused).toEqual(['[data-sidebar-control="Show sidebar"]']);
  });
  await act(async () => {
    reactProps(control("Show sidebar")).onClick();
    expect(focused).toEqual(['[data-sidebar-control="Show sidebar"]', '[data-sidebar-control="Hide sidebar"]']);
  });
});

test("a browser that hid the list starts with it hidden", async () => {
  saved.set("desk.sidebar", "hidden");
  await mount();
  expect(list()).toBeUndefined();
  expect(control("Show sidebar")).toBeDefined();
});

test("the palette command's title follows the state, and running it toggles", async () => {
  await mount();
  expect(commandById("threads.sidebar")?.title).toBe("Hide sidebar");
  await act(async () => void sidebarCommand.run({ store, thread: "" }, ""));
  expect(isSidebarHidden()).toBe(true);
  expect(commandById("threads.sidebar")?.title).toBe("Show sidebar");
  expect(list()).toBeUndefined();
});

test("Mod+B toggles, even from the message box", async () => {
  await mount();
  await press("KeyB", { nodeName: "TEXTAREA" });
  expect(list()).toBeUndefined();
  await press("KeyB", { nodeName: "TEXTAREA" });
  expect(list()).toBeDefined();
});

test("a hidden list says so with a dot while a chat waits on the owner, and not after", async () => {
  setSidebarHidden(true);
  await mount();
  const label = () => reactProps(control("Show sidebar"))["aria-label"];
  const hasDot = () => findAll(dom.container, (node) => node.attributes?.class === "needs-you-dot").length === 1;
  expect(label()).toBe("Show sidebar");
  expect(hasDot()).toBe(false);
  await act(async () => store.apply({ type: "event", event: asked("b", "ask1") }));
  expect(label()).toBe("Show sidebar (a chat needs you)");
  expect(hasDot()).toBe(true);
  await act(async () => store.apply({ type: "event", event: answered("b", "ask1") }));
  expect(label()).toBe("Show sidebar");
  expect(hasDot()).toBe(false);
});

test("a hidden list shows a dot for a finished chat's notice, until its parent is seen", async () => {
  setSidebarHidden(true);
  await mount();
  const label = () => reactProps(control("Show sidebar"))["aria-label"];
  const hasDot = () => findAll(dom.container, (node) => node.attributes?.class === "needs-you-dot").length === 1;
  expect(hasDot()).toBe(false);
  const triaged = event("a", "child.triaged", { child: "b", task: "t1", by: "worker", choice: "notify" });
  await act(async () => store.apply({ type: "event", event: triaged }));
  expect(label()).toBe("Show sidebar (a chat under another finished)");
  expect(hasDot()).toBe(true);
  // Seeing a notice never reaches the store, so the strip listens for it itself.
  await act(async () => markSeen("a", triaged.cursor));
  expect(label()).toBe("Show sidebar");
  expect(hasDot()).toBe(false);
});

test("another tab hiding the list hides it here at once, and one Mod+B shows it", async () => {
  await mount();
  expect(list()).toBeDefined();
  saved.set("desk.sidebar", "hidden");
  await act(async () => void globalThis.dispatchEvent(Object.assign(new Event("storage"), { key: "desk.sidebar" })));
  expect(list()).toBeUndefined();
  await press("KeyB", { nodeName: "TEXTAREA" });
  expect(list()).toBeDefined();
});

test("a storage event for another key leaves the list alone", async () => {
  await mount();
  saved.set("desk.sidebar", "hidden");
  await act(async () => void globalThis.dispatchEvent(Object.assign(new Event("storage"), { key: "desk.session" })));
  expect(list()).toBeDefined();
});

test("searching threads brings a hidden list back first", async () => {
  setSidebarHidden(true);
  await mount();
  await act(async () => void searchCommand.run({ store, thread: "" }, ""));
  expect(isSidebarHidden()).toBe(false);
  expect(list()).toBeDefined();
  // The command focuses the box in a timer, which must fire before the fake page goes.
  await act(async () => new Promise((done) => setTimeout(done, 5)));
});

test("a hidden list still remembers which branch of a chat you are in", async () => {
  setSidebarHidden(true);
  await mount("a");
  expect(saved.get("desk.lastBranch.a")).toBe("a");
});

// happy-dom doesn't lay out: these are the rules the page relies on.
test("the panes take the freed width, and the hide button shows on hover or focus", async () => {
  const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/threads/sidebar.css")).text();
  expect(css).toContain(".app:has(> .sidebar.collapsed) { grid-template-columns: 40px 1fr; }");
  expect(css).toContain(".sidebar:hover .hide-sidebar, .sidebar .hide-sidebar:focus-visible { opacity: 1; }");
});
