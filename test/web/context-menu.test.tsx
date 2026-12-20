// The context package's menu: a right-click on what desk marks opens desk's
// menu, drawn from the context.menu slot; anywhere else the browser's stays.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { act, type ComponentType } from "react";
import { IS_MAC } from "../../src/web/keys.ts";
import { context } from "../../src/web/packages/context/index.ts";
import type { MenuItem } from "../../src/web/packages/context/item.ts";
import { closeMenu, onContextMenu, rememberSelection } from "../../src/web/packages/context/menu.tsx";
import { contributionsOf, contributorsOf, packageDefinition, putBack, register, registeredIds, unregister, type CommandContext, type DeskPackage } from "../../src/web/slots.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

// A right-clicked element outside the rendered menu: attributes, a parent,
// and the closest() selectors targets.ts asks for.
class El {
  parent: El | null = null;
  constructor(public nodeName: string, public attrs: Record<string, string> = {}) {}
  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }
  closest(selector: string): El | null {
    const wanted = selector === "a[href]" ? "href" : selector.slice(1, -1);
    for (let node: El | null = this; node; node = node.parent) if (wanted in node.attrs) return node;
    return null;
  }
}
const chatRow = (thread = "t5") => new El("DIV", { "data-menu": "chat", "data-thread": thread });
function inMessage(child: El): El {
  child.parent = new El("DIV", { "data-menu": "message", "data-thread": "t1", "data-event": "e1" });
  return child;
}

let ran: { id: string; thread: string; args: string }[] = [];
const record = (id: string) => (ctx: CommandContext, args: string) => void ran.push({ id, thread: ctx.thread, args });
const items: MenuItem[] = [
  { on: "chat", id: "test.open", title: "Open", group: "open", run: record("open") },
  { on: "chat", id: "test.new", title: "New chat", group: "new", submenu: true },
  { on: "chat", id: "test.right", title: "Right", under: "test.new", run: record("right") },
  { on: "chat", id: "test.say", title: "Say", run: () => "Done it." },
  { on: "chat", id: "test.fail", title: "Fail", run: () => Promise.reject(new Error("no kettle")) },
  { on: "chat", id: "test.rename", title: "Rename…", group: "edit", ask: "New title", run: record("rename") },
  { on: "chat", id: "test.close", title: "Close", group: "layout", command: "test.close" },
  { on: "chat", id: "test.later", title: "Later", group: "layout", disabled: () => "Not now.", run: record("later") },
];

let written: string[] = [];
let opened: unknown[][] = [];
let selection = { toString: () => "", containsNode: () => true };

// An earlier file that loads desk's packages leaves them on, and their own
// items (a chat row's Archive, a message's Copy) would join this file's. They
// are set aside here and put back after, as is context if it was already on.
let setAside: DeskPackage[] = [];
let isOurs = false;
beforeAll(() => {
  const contributors = new Set(contributorsOf("context.menu").map((each) => each.packageId));
  contributors.delete("context");
  setAside = [...contributors].map((id) => packageDefinition(id)!);
  for (const pkg of setAside) unregister(pkg.id);
  isOurs = !registeredIds().includes("context");
  if (isOurs) register(context);
  register({
    id: "test-context",
    slots: {
      "context.menu": items,
      command: { id: "test.close", title: "Close", run: async (ctx: CommandContext, args: string) => record("close")(ctx, args) },
      keybinding: { keys: "Alt+W", command: "test.close" },
    },
  });
});
afterAll(() => {
  unregister("test-context");
  if (isOurs) unregister("context");
  for (const pkg of setAside) putBack(pkg);
});

beforeEach(() => {
  ran = [];
  written = [];
  opened = [];
  selection = { toString: () => "", containsNode: () => true };
  Object.assign(globalThis, {
    location: { hash: "#t-t1", href: "http://127.0.0.1:4000/" },
    innerWidth: 1000,
    innerHeight: 800,
    getSelection: () => selection,
    open: (...args: unknown[]) => void opened.push(args),
  });
  const clipboard = { writeText: (text: string) => (written.push(text), Promise.resolve()) };
  Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
});
afterEach(() => {
  closeMenu();
  for (const name of ["location", "innerWidth", "innerHeight", "getSelection", "open"]) delete (globalThis as any)[name];
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
});

function find(root: any, match: (node: any) => boolean): any {
  if (match(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
  return null;
}
function findAll(root: any, match: (node: any) => boolean, out: any[] = []): any[] {
  if (match(root)) out.push(root);
  for (const child of root.childNodes ?? []) findAll(child, match, out);
  return out;
}
const propsOf = (node: any) => node[Object.keys(node).find((name) => name.startsWith("__reactProps"))!];

function rightClick(target: El, extra: object = {}) {
  const e: any = { shiftKey: false, isTrusted: true, target, clientX: 40, clientY: 50, defaultPrevented: false, ...extra };
  e.preventDefault = () => void (e.defaultPrevented = true);
  return e;
}

async function mount(store: Store = createStore()) {
  const dom = installDom();
  // The fake DOM measures nothing; every box is 100 by 20.
  const proto = Object.getPrototypeOf(dom.container);
  proto.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 });
  proto.contains = function (node: any) {
    for (let each = node; each; each = each.parentNode) if (each === this) return true;
    return false;
  };
  // As in Chrome, an element with visibility: hidden takes no focus.
  const realFocus = proto.focus;
  proto.focus = function (this: any) {
    if (this.style?.visibility === "hidden") return;
    realFocus.call(this);
  };
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  const Menu = (context.slots!.status as { render: ComponentType<any> }).render;
  await act(async () => root.render(<Menu store={store} status={null} page={null} />));
  const item = (title: string) => find(dom.container, (node) => node.attributes?.role === "menuitem" && find(node, (each) => each.attributes?.class === "context-title" && each.textContent === title));
  return {
    page: dom.container,
    text: () => dom.container.textContent as string,
    menus: () => findAll(dom.container, (node) => node.attributes?.role === "menu"),
    titles: () => findAll(dom.container, (node) => node.attributes?.class === "context-title").map((node) => node.textContent),
    item,
    async open(target: El, extra: object = {}) {
      const e = rightClick(target, extra);
      await act(async () => onContextMenu(e, store));
      return e.defaultPrevented as boolean;
    },
    click: (title: string) => act(async () => propsOf(item(title)).onClick({ currentTarget: item(title) })),
    async unmount() {
      await act(async () => root.unmount());
      proto.focus = realFocus;
      dom.uninstall();
    },
  };
}

test("a right-click on a marked chat opens desk's menu: groups, separators, keys, reasons", async () => {
  const view = await mount();
  // The open chat's row: a key beside another chat's item would act on this one instead.
  expect(await view.open(chatRow("t1"))).toBe(true);
  const [menu] = view.menus();
  expect(menu.style).toMatchObject({ left: "40px", top: "50px", visibility: "" });
  const rows = menu.childNodes.map((node: any) => (node.attributes.role === "separator" ? "-" : node.textContent));
  expect(rows).toEqual(["Open", "-", "New chat›", "-", "Rename…", "-", `Close${IS_MAC ? "⌥W" : "Alt+W"}`, "LaterNot now.", "-", "Say", "Fail"]);
  expect(view.item("Close").attributes["aria-keyshortcuts"]).toBe("Alt+W");
  expect(view.item("Later").attributes["aria-disabled"]).toBe("true");
  expect(view.item("New chat").attributes["aria-haspopup"]).toBe("menu");
  // Focus is inside the menu once it is placed and shown, so Esc there is the menu's.
  expect((document as any).activeElement).toBe(menu);
  await view.unmount();
});

test("the browser keeps its menu with Shift, unmarked, scripted, or with nothing to show", async () => {
  const view = await mount();
  expect(await view.open(chatRow(), { shiftKey: true })).toBe(false);
  expect(await view.open(chatRow(), { isTrusted: false })).toBe(false);
  expect(await view.open(new El("DIV"))).toBe(false);
  expect(await view.open(new El("DIV", { "data-menu": "tool", "data-thread": "t1", "data-event": "e" }))).toBe(false);
  expect(await view.open(chatRow(), { defaultPrevented: true })).toBe(true);
  expect(view.menus()).toEqual([]);
  await view.unmount();
});

test("choosing an item runs it on the right-clicked chat and closes the menu", async () => {
  const view = await mount();
  await view.open(chatRow("t5"));
  await view.click("Open");
  expect(ran).toEqual([{ id: "open", thread: "t5", args: "" }]);
  expect(view.menus()).toEqual([]);
  await view.open(chatRow("t5"));
  await view.click("Close");
  expect(ran.at(-1)).toEqual({ id: "close", thread: "t5", args: "" });
  await view.unmount();
});

test("a disabled item does nothing", async () => {
  const view = await mount();
  await view.open(chatRow());
  await view.click("Later");
  expect(ran).toEqual([]);
  expect(view.menus().length).toBe(1);
  await view.unmount();
});

test("what an item says, or its error, stays at the menu's foot", async () => {
  const view = await mount();
  await view.open(chatRow());
  await view.click("Say");
  expect(find(view.page, (node) => node.attributes?.role === "status").textContent).toBe("Done it.");
  await view.click("Fail");
  expect(find(view.page, (node) => node.attributes?.role === "alert").textContent).toBe("no kettle");
  expect(view.menus().length).toBe(1);
  await view.unmount();
});

test("a slow item that finishes after its menu closed leaves the next menu open", async () => {
  let finish = () => {};
  const slow = () => new Promise<void>((resolve) => (finish = resolve));
  register({ id: "test-context-slow", slots: { "context.menu": { on: "chat", id: "test.slow", title: "Slow", run: slow } } });
  const view = await mount();
  await view.open(chatRow());
  await view.click("Slow");
  await act(async () => closeMenu());
  await view.open(chatRow());
  await act(async () => finish());
  expect(view.menus().length).toBe(1);
  unregister("test-context-slow");
  await view.unmount();
});

test("a scroll the page makes, such as a streaming chat's, leaves the menu open; the owner's wheel closes it", async () => {
  const view = await mount();
  await view.open(chatRow());
  await act(async () => void dispatchEvent(new Event("scroll")));
  expect(view.menus().length).toBe(1);
  await act(async () => void dispatchEvent(new Event("wheel")));
  expect(view.menus()).toEqual([]);
  await view.open(chatRow());
  await act(async () => void dispatchEvent(new Event("touchmove")));
  expect(view.menus()).toEqual([]);
  await view.unmount();
});

test("an item that asks takes one line first", async () => {
  const view = await mount();
  await view.open(chatRow("t5"));
  await view.click("Rename…");
  const input = () => find(view.page, (node) => node.tagName === "input");
  expect(input().attributes["aria-label"]).toBe("New title");
  await act(async () => propsOf(input()).onChange({ target: { value: "Plans" } }));
  await act(async () => propsOf(find(view.page, (node) => node.tagName === "form")).onSubmit({ preventDefault() {} }));
  expect(ran).toEqual([{ id: "rename", thread: "t5", args: "Plans" }]);
  await view.unmount();
});

test("a submenu opens beside its item", async () => {
  const view = await mount();
  await view.open(chatRow());
  expect(view.item("New chat").attributes["aria-expanded"]).toBe("false");
  await view.click("New chat");
  expect(view.item("New chat").attributes["aria-expanded"]).toBe("true");
  const sub = view.menus()[1];
  expect(sub.textContent).toBe("Right");
  expect(sub.style).toMatchObject({ left: "100px", top: "8px" });
  await view.click("Right");
  expect(ran).toEqual([{ id: "right", thread: "t5", args: "" }]);
  await view.unmount();
});

test("Esc closes the menu and is taken, so it never stops a reply, and focus goes back", async () => {
  const view = await mount();
  const before = { focus() {} };
  const focused = spyOn(before, "focus");
  (document as any).activeElement = before;
  await view.open(chatRow());
  const e = { key: "Escape", defaultPrevented: false, preventDefault: () => void (e.defaultPrevented = true), stopPropagation() {} };
  await act(async () => propsOf(find(view.page, (node) => node.attributes?.class === "context-root")).onKeyDown(e));
  expect(e.defaultPrevented).toBe(true);
  expect(view.menus()).toEqual([]);
  expect(focused).toHaveBeenCalled();
  await view.unmount();
});

test("an item that moved the focus keeps it there when the menu closes", async () => {
  const composer = { focus() {} };
  register({ id: "test-context-focus", slots: { "context.menu": { on: "chat", id: "test.compose", title: "Compose", run: () => void ((document as any).activeElement = composer) } } });
  const view = await mount();
  const before = { focus() {} };
  const focused = spyOn(before, "focus");
  (document as any).activeElement = before;
  await view.open(chatRow());
  await view.click("Compose");
  expect(view.menus()).toEqual([]);
  expect(focused).not.toHaveBeenCalled();
  expect((document as any).activeElement).toBe(composer);
  unregister("test-context-focus");
  await view.unmount();
});

test("Copy on a selection writes it inside the click, then lists the message's items", async () => {
  register({ id: "test-context-message", slots: { "context.menu": { on: "message", id: "test.branch", title: "Branch from here", group: "branch", run: record("branch") } } });
  const view = await mount();
  selection = { toString: () => "two words", containsNode: () => true };
  rememberSelection({ button: 2 } as PointerEvent);
  await view.open(inMessage(new El("P")));
  expect(view.titles()).toEqual(["Copy", "Branch from here"]);
  // No await between the click and the write: Safari refuses a write after one.
  await act(async () => {
    propsOf(view.item("Copy")).onClick({ currentTarget: view.item("Copy") });
    expect(written).toEqual(["two words"]);
  });
  unregister("test-context-message");
  await view.unmount();
});

test("a word the browser selected on the press itself is no selection", async () => {
  const view = await mount();
  rememberSelection({ button: 2 } as PointerEvent);
  selection = { toString: () => "word", containsNode: () => true };
  expect(await view.open(inMessage(new El("P")))).toBe(false);
  await view.unmount();
});

test("Copy is disabled where the browser has no clipboard", async () => {
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  const view = await mount();
  selection = { toString: () => "two words", containsNode: () => true };
  rememberSelection({ button: 2 } as PointerEvent);
  await view.open(inMessage(new El("P")));
  expect(view.item("Copy").attributes["aria-disabled"]).toBe("true");
  expect(view.text()).toContain("The browser allows copying only on https or localhost.");
  await view.unmount();
});

test("a link opens with noopener and copies its address", async () => {
  const view = await mount();
  const link = inMessage(new El("A", { href: "https://example.com/x" }));
  await view.open(link);
  expect(view.titles()).toEqual(["Open link", "Copy link address"]);
  await view.click("Open link");
  expect(opened).toEqual([["https://example.com/x", "_blank", "noopener,noreferrer"]]);
  await view.open(link);
  await view.click("Copy link address");
  expect(written).toEqual(["https://example.com/x"]);
  await view.unmount();
});

test("a chat row's own #t- link is desk's, so the row shows only the chat's items", async () => {
  const view = await mount();
  const row = chatRow("t5");
  const name = new El("A", { href: "#t-t5" });
  name.parent = row;
  await view.open(name);
  expect(view.titles()).not.toContain("Open link");
  expect(view.titles()[0]).toBe("Open");
  await view.unmount();
});

test("turned off, nothing listens for right-clicks", async () => {
  const added = spyOn(globalThis, "addEventListener");
  const removed = spyOn(globalThis, "removeEventListener");
  const view = await mount();
  expect(added.mock.calls.some((call) => call[0] === "contextmenu")).toBe(true);
  await view.unmount();
  expect(removed.mock.calls.some((call) => call[0] === "contextmenu")).toBe(true);
  added.mockRestore();
  removed.mockRestore();
  const menu = (context.slots!.status as { render: unknown }).render;
  unregister("context");
  expect(contributionsOf("status").some((each) => each.render === menu)).toBe(false);
  register(context);
});
