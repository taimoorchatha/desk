// The phone's top bar (docs/spec/mobile.md, MBE): below 700 px the list is a
// drawer, the bar's Commands button opens the palette, a hidden list waits for
// a wide screen, and a chat picked in the drawer shows as its row, expanded and in view.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { commandById, onKeyDown } from "../../src/web/keys.ts";
import "../../src/web/packages/index.ts";
import { attachShell } from "../../src/web/packages/panes/keys.ts";
import { EMPTY_LAYOUT, openAt, openBeside, openThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { isPaletteOpen, setPaletteOpen } from "../../src/web/packages/palette/state.ts";
import { searchCommand } from "../../src/web/packages/threads/search.tsx";
import { setDrawerOpen } from "../../src/web/packages/threads/sidebar-hide.tsx";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { answered, asked, childOf, created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
const saved = new Map<string, string>();
let narrow = true;
let widthListeners: (() => void)[] = [];
let dom: ReturnType<typeof installDom>;
let root: any;

beforeEach(() => {
  saved.clear();
  narrow = true;
  widthListeners = [];
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
  (globalThis as any).matchMedia = (query: string) => ({
    get matches() {
      return query === "(max-width: 699px)" && narrow;
    },
    addEventListener: (_: string, on: () => void) => widthListeners.push(on),
    removeEventListener() {},
  });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  dom?.uninstall();
  attachShell(null);
  setPaletteOpen(false);
  setDrawerOpen(false);
  globalThis.fetch = realFetch;
  for (const name of ["matchMedia", "localStorage", "location"]) delete (globalThis as any)[name];
});

function storeWith(...threads: string[]): Store {
  const store = createStore();
  for (const thread of threads) store.apply({ type: "event", event: created(thread, `Title ${thread}`) });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}

// row(t1 | t2, t3), with t3 focused.
function twoPanes(): Layout {
  const split = openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2");
  return openAt(split, "t3", split.focused, "middle");
}

const nav = () => find(dom.container, (node) => node.tagName === "nav");
const button = (text: string) => find(dom.container, (node) => node.tagName === "button" && node.textContent === text);
const link = (thread: string) => find(nav(), (node) => node.tagName === "a" && node.attributes.href === `#t-${thread}`);
const row = (key: string) => find(dom.container, (node) => node.attributes?.["data-row"] === key);
const header = (key: string) => find(row(key), (node) => node.tagName === "button" && node.attributes["aria-expanded"] !== undefined);
const isExpanded = (key: string) => header(key).attributes["aria-expanded"] === "true";
const click = (node: any, e: object = {}) => act(async () => reactProps(node).onClick({ metaKey: false, ctrlKey: false, preventDefault() {}, ...e }));
const settle = () => act(async () => new Promise((done) => setTimeout(done, 10)));
const resizeTo = (isNarrow: boolean) =>
  act(async () => {
    narrow = isNarrow;
    widthListeners.forEach((on) => on());
  });

// The fake page draws nothing and looks nothing up, so it gets the few
// lookups the sidebar makes, and records each scroll with the row's state then.
let scrolls: { key: string; expanded: boolean }[] = [];
function teachTheFakePage() {
  scrolls = [];
  const element = Object.getPrototypeOf(dom.container);
  // The fake page has some of these already, which other test files rely on.
  const names = ["getBoundingClientRect", "getAttribute", "querySelector", "click", "scrollIntoView"];
  const before = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(element, name)]));
  element.getBoundingClientRect = () => ({ top: 0, bottom: 0 });
  element.getAttribute = function (name: string) {
    return this.attributes[name] ?? null;
  };
  element.querySelector = function (selector: string) {
    if (selector !== "button[aria-expanded]") return null;
    return find(this, (node) => node.tagName === "button" && node.attributes["aria-expanded"] !== undefined) ?? null;
  };
  element.click = function () {
    reactProps(this).onClick();
  };
  element.scrollIntoView = function () {
    const key = this.attributes["data-row"];
    if (key) scrolls.push({ key, expanded: isExpanded(key) });
  };
  (document as any).querySelector = (selector: string) => {
    const [, key] = selector.match(/^\[data-row="([^"]*)"\]$/) ?? [];
    return key === undefined ? null : (row(key) ?? null);
  };
  return () => {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(element, name, descriptor);
      else delete element[name];
    }
  };
}

async function mountApp(layout: Layout, store: Store) {
  saved.set("desk.panes", JSON.stringify(layout));
  dom = installDom();
  const forget = teachTheFakePage();
  const uninstall = dom.uninstall;
  dom.uninstall = () => {
    forget();
    uninstall();
  };
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<App store={store} />));
}

async function mountSidebar(store: Store) {
  dom = installDom();
  (document as any).querySelector = () => null;
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () =>
    root.render(
      <StoreContext.Provider value={store}>
        <Sidebar store={store} active={null} defaultWorkspace="/home/me" version="" />
      </StoreContext.Provider>,
    ),
  );
}

test("picking the focused chat in the drawer opens its folded row again and brings it into view", async () => {
  await mountApp(twoPanes(), storeWith("t1", "t2", "t3"));
  expect(isExpanded("t3")).toBe(true);
  await click(header("t3"));
  expect(isExpanded("t3")).toBe(false);
  await click(button("Threads"));
  expect(nav().attributes.class).toBe("sidebar open");
  scrolls = [];
  await click(link("t3"));
  await settle();
  expect(nav().attributes.class).toBe("sidebar");
  expect(isExpanded("t3")).toBe(true);
  expect(scrolls.at(-1)).toEqual({ key: "t3", expanded: true });
});

test("picking another chat scrolls to its row once the row has grown, not before", async () => {
  await mountApp(twoPanes(), storeWith("t1", "t2", "t3"));
  await click(button("Threads"));
  scrolls = [];
  await click(link("t1"));
  await settle();
  expect(isExpanded("t1")).toBe(true);
  expect(scrolls.at(-1)).toEqual({ key: "t1", expanded: true });
});

test("a chat not open yet becomes a row, expanded and in view", async () => {
  await mountApp(openThread(EMPTY_LAYOUT, "t1"), storeWith("t1", "t2"));
  expect(row("t2")).toBeUndefined();
  await click(link("t2"));
  await settle();
  expect(isExpanded("t2")).toBe(true);
  expect(scrolls.at(-1)).toEqual({ key: "t2", expanded: true });
});

test("the Commands button runs palette.open and closes the drawer", async () => {
  await mountSidebar(storeWith("t1"));
  await click(button("Threads"));
  expect(nav().attributes.class).toBe("sidebar open");
  const commands = button("Commands");
  expect(commands.attributes["aria-haspopup"]).toBe("dialog");
  await click(commands);
  expect(isPaletteOpen()).toBe(true);
  expect(nav().attributes.class).toBe("sidebar");
});

test("below 700 px a list hidden on a wide screen still shows the bar; widening hides it again", async () => {
  saved.set("desk.sidebar", "hidden");
  await mountSidebar(storeWith("t1"));
  expect(button("Threads")).toBeDefined();
  expect(button("Commands")).toBeDefined();
  expect(link("t1")).toBeDefined();
  expect(findAll(dom.container, (node) => node.attributes?.["data-sidebar-control"] === "Show sidebar")).toHaveLength(0);
  await resizeTo(false);
  expect(nav().attributes.class).toBe("sidebar collapsed");
  expect(link("t1")).toBeUndefined();
  expect(saved.get("desk.sidebar")).toBe("hidden");
});

// The strip's dot must never stay out of sight, and below 700 px the strip is the closed drawer.
test("the closed drawer's Threads button says when a chat needs you or one under another finished", async () => {
  saved.set("desk.sidebar", "hidden");
  const store = storeWith("p");
  store.apply({ type: "event", event: created("q", "Title q", childOf("p")) });
  await mountSidebar(store);
  const toggle = () => button("Threads");
  const label = () => toggle().attributes["aria-label"];
  const hasDot = () => findAll(toggle(), (node) => node.attributes?.class === "needs-you-dot").length === 1;
  expect(label()).toBeUndefined();
  expect(hasDot()).toBe(false);
  await act(async () => store.apply({ type: "event", event: asked("q", "ask1") }));
  expect(label()).toBe("Threads (a chat needs you)");
  expect(hasDot()).toBe(true);
  // Open, the drawer's rows carry the marks themselves.
  await click(toggle());
  expect(label()).toBeUndefined();
  expect(hasDot()).toBe(false);
  await click(toggle());
  await act(async () => store.apply({ type: "event", event: answered("q", "ask1") }));
  expect(label()).toBeUndefined();
  const triaged = event("p", "child.triaged", { child: "q", task: "t1", by: "worker", choice: "notify" });
  await act(async () => store.apply({ type: "event", event: triaged }));
  expect(label()).toBe("Threads (a chat under another finished)");
  expect(hasDot()).toBe(true);
});

const pressModB = (store: Store) => {
  const e = { code: "KeyB", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, target: null, isComposing: false, defaultPrevented: false, preventDefault() {} };
  return act(async () => onKeyDown(e as any, store, false));
};

// The stored choice waits for a wide window, so on a narrow one nothing may change it unseen.
test("below 700 px Mod+B and its palette item open and close the drawer, and keep the wide window's choice", async () => {
  saved.set("desk.sidebar", "hidden");
  const store = storeWith("t1");
  await mountSidebar(store);
  expect(commandById("threads.sidebar")?.title).toBe("Show threads");
  await pressModB(store);
  expect(nav().attributes.class).toBe("sidebar open");
  expect(button("Threads").attributes["aria-expanded"]).toBe("true");
  expect(commandById("threads.sidebar")?.title).toBe("Hide threads");
  await act(async () => void (await commandById("threads.sidebar")!.run({ store, thread: "" }, "")));
  expect(nav().attributes.class).toBe("sidebar");
  expect(saved.get("desk.sidebar")).toBe("hidden");
  await resizeTo(false);
  expect(nav().attributes.class).toBe("sidebar collapsed");
  expect(commandById("threads.sidebar")?.title).toBe("Show sidebar");
  await pressModB(store);
  expect(saved.get("desk.sidebar")).toBe("shown");
});

test("below 700 px Search threads leaves a list hidden on a wide window hidden there", async () => {
  saved.set("desk.sidebar", "hidden");
  const store = storeWith("t1");
  await mountSidebar(store);
  await act(async () => void (await searchCommand.run({ store, thread: "" }, "")));
  await settle();
  expect(saved.get("desk.sidebar")).toBe("hidden");
  await resizeTo(false);
  expect(nav().attributes.class).toBe("sidebar collapsed");
});

// Nothing here lays out, so these check the rules a phone relies on.
test("the drawer, the Commands button and the bar start below 700 px, where the panes become rows; the hide button goes", async () => {
  const read = (path: string) => Bun.file(join(import.meta.dir, "../../src/web", path)).text();
  const narrowRules = (css: string) => {
    const start = css.indexOf("@media (max-width: 699px) {");
    return start === -1 ? "" : css.slice(start, css.indexOf("\n}", start));
  };
  const own = await read("packages/threads/sidebar.css");
  const core = await read("styles.css");
  expect(own).not.toContain("640px");
  expect(own).toContain(".sidebar .drawer-toggle, .sidebar .commands-button { display: none; }");
  expect(narrowRules(own)).toContain(".sidebar .commands-button { display: block;");
  expect(narrowRules(own)).toContain(".sidebar .hide-sidebar { display: none; }");
  expect(narrowRules(own)).toContain(".sidebar .drawer { display: none;");
  // mobile.md: targets are at least 44 px.
  expect(narrowRules(own)).toContain(".sidebar .drawer-toggle, .sidebar .commands-button { min-height: 44px; }");
  expect(narrowRules(core)).toContain(".app { grid-template-columns: 1fr; grid-template-rows: auto 1fr; }");
});

// Between 641 and 699 px a panel in the bar's flow grew the bar and pushed the panes down.
test("New thread's panel floats under the bar at the width the bar starts", async () => {
  const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/threads/new-thread.css")).text();
  const start = css.indexOf("@media (max-width: 699px) {");
  expect(css).not.toContain("640px");
  expect(start).toBeGreaterThan(-1);
  expect(css.slice(start, css.indexOf("\n}", start))).toContain(".nt-panel { position: fixed;");
});
