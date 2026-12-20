// The pane shortcuts, pressed through the core key listener as keybinding
// contributions, on a layout the test lends in place of a mounted shell.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { App } from "../../src/web/app.tsx";
import { onKeyDown } from "../../src/web/keys.ts";
import "../../src/web/packages/index.ts";
import { attachList, attachShell, paneCommands } from "../../src/web/packages/panes/keys.ts";
import { activeThread, closeThread, collapsed, edgeAt, EMPTY_LAYOUT, itemKey, leaves, openBeside, openThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { parseLayout } from "../../src/web/packages/panes/saved.ts";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let current: Layout;

function find(root: any, match: (node: any) => boolean): any {
  if (match(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
  return null;
}
const propsOf = (node: any) => node[Object.keys(node).find((name) => name.startsWith("__reactProps"))!];

beforeEach(() => {
  (globalThis as any).location = { hash: "" };
  current = twoPanes();
  attachShell({ layout: () => current, change: (next) => void (current = next), close: (key) => void (current = closeThread(current, key)) });
});
afterEach(() => {
  attachShell(null);
  attachList(null);
  delete (globalThis as any).location;
});

type Mods = { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean };

// Presses a key as macOS reports it, unless isMac is false, and says whether desk took it.
function press(code: string, mods: Mods = {}, isMac = true, target: unknown = null): boolean {
  const e = { code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods, target, isComposing: false, defaultPrevented: false };
  onKeyDown(Object.assign(e, { preventDefault: () => void (e.defaultPrevented = true) }) as any, createStore(), isMac);
  return e.defaultPrevented;
}
const cmd = (code: string) => press(code, { metaKey: true });
const alt = (code: string) => press(code, { altKey: true });

function tabsOf(layout: Layout): string[][] {
  return leaves(layout.root).map((leaf) => leaf.tabs.map((tab) => itemKey(tab)));
}

// One pane with a and b (b showing), and c in a pane to its right, focused.
function twoPanes(): Layout {
  return openBeside(openThread(openThread(EMPTY_LAYOUT, "a"), "b"), "c");
}

test("Mod+\\ moves the focused tab into a new pane on the right, with Mod as Ctrl off a Mac", () => {
  cmd("Digit1");
  press("Backslash", { ctrlKey: true }, false);
  expect(tabsOf(current)).toEqual([["a"], ["b"], ["c"]]);
  expect(activeThread(current)).toBe("b");
});

test("Mod+W and Alt+W close the focused tab, Alt+W from the message box off a Mac", () => {
  expect(cmd("KeyW")).toBe(true);
  expect(tabsOf(current)).toEqual([["a", "b"]]);
  press("KeyW", { altKey: true }, false, { nodeName: "TEXTAREA" });
  expect(tabsOf(current)).toEqual([["a"]]);
});

test("Option keys in the message box on a Mac type their characters and leave the panes alone", () => {
  const before = current;
  const messageBox = { nodeName: "TEXTAREA" };
  for (const code of ["Digit5", "BracketRight", "BracketLeft", "KeyW"]) {
    expect(press(code, { altKey: true }, true, messageBox)).toBe(false);
  }
  expect(current).toBe(before);
});

test("Ctrl+1..9 and Ctrl+\\ work from the message box on a Mac", () => {
  const messageBox = { nodeName: "TEXTAREA" };
  expect(press("Digit1", { ctrlKey: true }, true, messageBox)).toBe(true);
  expect(activeThread(current)).toBe("b");
  press("Backslash", { ctrlKey: true }, true, messageBox);
  expect(tabsOf(current)).toEqual([["a"], ["b"], ["c"]]);
});

test("Mod or Alt+1 to 9 focus a pane by its place, and a pane that isn't there changes nothing", () => {
  cmd("Digit1");
  expect(activeThread(current)).toBe("b");
  alt("Digit2");
  expect(activeThread(current)).toBe("c");
  const before = current;
  expect(alt("Digit9")).toBe(true);
  expect(current).toBe(before);
});

test("Ctrl+Tab and Alt+] cycle the focused pane's tabs forward, and Alt+[ back", () => {
  cmd("Digit1");
  press("Tab", { ctrlKey: true });
  expect(activeThread(current)).toBe("a");
  alt("BracketRight");
  expect(activeThread(current)).toBe("b");
  alt("BracketLeft");
  expect(activeThread(current)).toBe("a");
});

test("other keys, a close with no tab, and keys with no pane shell are left to the browser", () => {
  expect(press("KeyW")).toBe(false);
  current = EMPTY_LAYOUT;
  expect(cmd("KeyW")).toBe(false);
  attachShell(null);
  expect(cmd("Digit1")).toBe(false);
  expect(alt("BracketRight")).toBe(false);
});

test("the mounted pane shell takes the keys the core listener hears, and an open tab menu keeps its Esc", async () => {
  attachShell(null);
  const saved = new Map([["desk.panes", JSON.stringify(twoPanes())]]);
  const dom = installDom();
  const realFetch = globalThis.fetch;
  Object.assign(globalThis, {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) },
    fetch: async () => new Response("{}", { status: 500 }),
  });
  (document as any).querySelector = () => null;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(createElement(App, { store: createStore() })));
    const e = Object.assign(new Event("keydown", { cancelable: true }), { code: "KeyW", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false });
    await act(async () => void window.dispatchEvent(e));
    expect(tabsOf(parseLayout(saved.get("desk.panes")!))).toEqual([["a", "b"]]);
    const menu = find(dom.container, (node) => node.tagName === "details");
    const esc = { key: "Escape", currentTarget: { open: true }, defaultPrevented: false, preventDefault: () => void (esc.defaultPrevented = true) };
    propsOf(menu).onKeyDown(esc);
    expect(esc).toMatchObject({ currentTarget: { open: false }, defaultPrevented: true });
    await act(async () => root.unmount());
    // The composer gets focus a tick after a key; that tick runs before the DOM goes.
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    globalThis.fetch = realFetch;
    delete (globalThis as any).matchMedia;
    delete (globalThis as any).localStorage;
    dom.uninstall();
  }
});

test("collapsing for a narrow screen shows every tab in one pane, on the focused chat", () => {
  const layout = twoPanes();
  const leaf = collapsed(layout)!;
  expect(leaf.tabs.map((tab) => itemKey(tab))).toEqual(["a", "b", "c"]);
  expect(itemKey(leaf.tabs[leaf.active]!)).toBe("c");
  expect(leaf.id).toBe(layout.focused);
  expect(collapsed(EMPTY_LAYOUT)).toBeNull();
});

test("a tab dropped near a pane's edge splits that way, and elsewhere joins its tabs", () => {
  const box = { left: 100, top: 0, width: 400, height: 200 };
  expect(edgeAt(110, 100, box)).toBe("left");
  expect(edgeAt(490, 100, box)).toBe("right");
  expect(edgeAt(300, 5, box)).toBe("top");
  expect(edgeAt(300, 190, box)).toBe("bottom");
  expect(edgeAt(300, 100, box)).toBe("middle");
  // In a corner, the nearer edge wins.
  expect(edgeAt(105, 190, box)).toBe("left");
});

test("a terminal asked for while no shell is on the page appears when the next shell attaches", async () => {
  const { showTerminal } = await import("../../src/web/packages/panes/keys.ts");
  attachShell(null);
  showTerminal("late", "/home/me");
  let layout: Layout = EMPTY_LAYOUT;
  attachShell({ layout: () => layout, change: (next) => void (layout = next), close: (key) => void (layout = closeThread(layout, key)) });
  expect(leaves(layout.root).flatMap((leaf) => leaf.tabs.map(itemKey))).toEqual(["terminal:late"]);

  // Asked for once only: a later shell starts clean.
  let again: Layout = EMPTY_LAYOUT;
  attachShell({ layout: () => again, change: (next) => void (again = next), close: (key) => void (again = closeThread(again, key)) });
  expect(again).toBe(EMPTY_LAYOUT);
});

// A browser of the given width with the Layout setting saved as mode, or unset.
function browser(mode: string | null, narrow: boolean): Map<string, string> {
  const saved = new Map<string, string>(mode ? [["desk.layout.mode", mode]] : []);
  Object.assign(globalThis, {
    matchMedia: () => ({ matches: narrow }),
    localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) },
    window: { dispatchEvent: () => true },
  });
  return saved;
}
function leaveBrowser() {
  delete (globalThis as any).matchMedia;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).window;
}

// The list layout as keys.ts sees it: which rows were folded and which one is maximized.
function fakeList() {
  const folded: string[] = [];
  let maximized: string | null = null;
  attachList({ fold: (key) => void folded.push(key), maximized: () => maximized, maximize: (key) => void (maximized = key) });
  return { folded, maximized: () => maximized };
}

const runCommand = (id: string) => paneCommands.find((command) => command.id === id)!.run({} as any, "");

test("in the List layout Ctrl+M folds the focused row and minimizes no pane", () => {
  browser("list", false);
  try {
    const rows = fakeList();
    const before = current;
    expect(press("KeyM", { ctrlKey: true })).toBe(true);
    expect(rows.folded).toEqual(["c"]);
    expect(current).toBe(before);
    // Before the list lends its rows, the panes behind it still stay as they are.
    attachList(null);
    press("KeyM", { ctrlKey: true });
    expect(current).toBe(before);
  } finally {
    leaveBrowser();
  }
});

test("in the List layout, moving a tab to a new pane on the right changes nothing", () => {
  browser("list", false);
  try {
    current = openThread(current, "z");
    const before = current;
    runCommand("panes.split-right");
    expect(current).toBe(before);
  } finally {
    leaveBrowser();
  }
});

test("where panes show, moving a tab to a new pane on the right makes one", () => {
  browser("automatic", false);
  try {
    // A second tab in the focused pane, so moving one out leaves the pane open.
    current = openThread(current, "z");
    const before = leaves(current.root).length;
    runCommand("panes.split-right");
    expect(leaves(current.root).length).toBe(before + 1);
  } finally {
    leaveBrowser();
  }
});

test("Ctrl+M still minimizes the focused pane where panes show", () => {
  browser("automatic", false);
  try {
    const rows = fakeList();
    press("KeyM", { ctrlKey: true });
    expect(rows.folded).toEqual([]);
    expect(leaves(current.root).find((leaf) => leaf.tabs.some((tab) => itemKey(tab) === "c"))?.minimized).toBe(true);
  } finally {
    leaveBrowser();
  }
});

test("Maximize or restore row maximizes the focused row, and run again goes back to the list", async () => {
  expect(paneCommands.find((command) => command.id === "panes.maximize")?.title).toBe("Maximize or restore row");
  const rows = fakeList();
  await runCommand("panes.maximize");
  expect(rows.maximized()).toBe("c");
  await runCommand("panes.maximize");
  expect(rows.maximized()).toBeNull();
  // With no list on the page there is no row to maximize.
  attachList(null);
  await runCommand("panes.maximize");
  expect(rows.maximized()).toBeNull();
});

test("Layout: list / panes flips what shows now and keeps it in this browser", async () => {
  expect(paneCommands.find((command) => command.id === "panes.layout")?.title).toBe("Layout: list / panes");
  try {
    const wide = browser(null, false);
    await runCommand("panes.layout");
    expect(wide.get("desk.layout.mode")).toBe("list");
    await runCommand("panes.layout");
    expect(wide.get("desk.layout.mode")).toBe("panes");

    // On a phone Automatic already shows the list, so the flip shows panes.
    const phone = browser("automatic", true);
    await runCommand("panes.layout");
    expect(phone.get("desk.layout.mode")).toBe("panes");
  } finally {
    leaveBrowser();
  }
});

// The real list at desktop width with Layout: List, so the keys reach the
// rows the mounted list lends, as they do in the running app.
test("in the List layout the mounted list folds on Ctrl+M and maximizes and restores on the command", async () => {
  attachShell(null);
  const saved = new Map([
    ["desk.panes", JSON.stringify(twoPanes())],
    ["desk.layout.mode", "list"],
  ]);
  const dom = installDom();
  const realFetch = globalThis.fetch;
  // Maximizing pushes a history entry and restoring goes back from it.
  let state: unknown = null;
  Object.assign(globalThis, {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) },
    fetch: async () => new Response("{}", { status: 500 }),
    history: {
      get state() {
        return state;
      },
      pushState: (next: unknown) => void (state = next),
      replaceState: (next: unknown) => void (state = next),
      back: () => void (state = null),
    },
  });
  (document as any).querySelector = () => null;
  const element = Object.getPrototypeOf(dom.container);
  element.getBoundingClientRect = () => ({ top: 0, bottom: 0 });
  // A maximized row looks for its composer to focus; there is none to find here.
  element.querySelector = () => null;
  const row = (key: string) => find(dom.container, (node) => node.attributes?.["data-row"] === key);
  const toggleOf = (key: string) => find(row(key), (node) => node.attributes?.class === "row-toggle");
  const maximized = () => JSON.parse(saved.get("desk.list")!).maximized;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(createElement(App, { store: createStore() })));
    expect(toggleOf("c").attributes["aria-expanded"]).toBe("true");
    const e = Object.assign(new Event("keydown", { cancelable: true }), { code: "KeyM", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false });
    await act(async () => void window.dispatchEvent(e));
    expect(toggleOf("c").attributes["aria-expanded"]).toBe("false");

    await act(async () => void (await runCommand("panes.maximize")));
    expect(maximized()).toBe("c");
    await act(async () => void (await runCommand("panes.maximize")));
    expect(maximized()).toBeNull();
    await act(async () => root.unmount());
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    globalThis.fetch = realFetch;
    delete element.getBoundingClientRect;
    delete element.querySelector;
    delete (globalThis as any).matchMedia;
    delete (globalThis as any).localStorage;
    delete (globalThis as any).history;
    dom.uninstall();
  }
});
