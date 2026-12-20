// The context menu from the keyboard: Shift+F10 and the menu key open it on
// the focused element, and inside it the arrows, Home, End, typed letters,
// submenus, Tab and Esc move as a native menu's do, without the focus leaving it.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { act, type ComponentType } from "react";
import { onKeyDown as onPageKey } from "../../src/web/keys.ts";
import { context } from "../../src/web/packages/context/index.ts";
import type { MenuItem } from "../../src/web/packages/context/item.ts";
import { closeMenu, onContextMenu, openFromTouch, typeahead } from "../../src/web/packages/context/menu.tsx";
import { register, registeredIds, unregister, type CommandContext } from "../../src/web/slots.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

// A focusable element outside the rendered menu, with the closest() selectors targets.ts asks for.
class El {
  parent: El | null = null;
  focused = 0;
  constructor(public nodeName: string, public attrs: Record<string, string> = {}) {}
  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }
  closest(selector: string): El | null {
    const wanted = selector === "a[href]" ? "href" : selector.slice(1, -1);
    for (let node: El | null = this; node; node = node.parent) if (wanted in node.attrs) return node;
    return null;
  }
  getBoundingClientRect() {
    return { left: 30, top: 200, right: 300, bottom: 224, width: 270, height: 24 };
  }
  focus() {
    this.focused++;
    (document as any).activeElement = this;
  }
}
const chatRow = () => new El("DIV", { "data-menu": "chat", "data-thread": "t5" });

let ran: string[] = [];
const record = (id: string) => () => void ran.push(id);
const items: MenuItem[] = [
  { on: "chat", id: "test.open", title: "Open in a new pane", group: "open", run: record("open") },
  { on: "chat", id: "test.new", title: "New chat", group: "new", submenu: true },
  { on: "chat", id: "test.right", title: "Right", under: "test.new", run: record("right") },
  { on: "chat", id: "test.left", title: "Left", under: "test.new", run: record("left") },
  { on: "chat", id: "test.rename", title: "Rename…", group: "edit", run: record("rename") },
  { on: "chat", id: "test.archive", title: "Archive", group: "danger", run: record("archive") },
  { on: "chat", id: "test.redact", title: "Redact title…", group: "danger", disabled: () => "Nothing to redact.", run: record("redact") },
];

// Turned on here only if the package list hasn't, so later files still find it on.
let isOurs = false;
beforeAll(() => {
  isOurs = !registeredIds().includes("context");
  if (isOurs) register(context);
  register({
    id: "test-context-keys",
    slots: {
      "context.menu": items,
      // Stands for the palette's Esc, which stops a running reply.
      command: [
        { id: "test.stop", title: "Stop", run: async () => void ran.push("stop") },
        { id: "test.panel", title: "Side panel", run: async () => void ran.push("panel") },
      ],
      keybinding: [
        { keys: "Escape", command: "test.stop" },
        // Stands for a desk shortcut, such as Alt+/ for the side panel.
        { keys: "Alt+/", command: "test.panel" },
      ],
    },
  });
});
afterAll(() => {
  unregister("test-context-keys");
  if (isOurs) unregister("context");
});
beforeEach(() => {
  ran = [];
  Object.assign(globalThis, { location: { hash: "#t-t1", href: "http://127.0.0.1:4000/" }, innerWidth: 1000, innerHeight: 800, getSelection: () => null });
});
afterEach(() => {
  closeMenu();
  for (const name of ["location", "innerWidth", "innerHeight", "getSelection"]) delete (globalThis as any)[name];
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
const focused = () => (document as any).activeElement;
const titleOf = (node: any) => find(node, (each) => each.attributes?.class === "context-title")?.textContent;

async function mount(store: Store = createStore()) {
  const dom = installDom();
  // The fake DOM measures nothing; every box is 100 by 20.
  const proto = Object.getPrototypeOf(dom.container);
  proto.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 });
  proto.contains = function (node: any) {
    for (let each = node; each; each = each.parentNode) if (each === this) return true;
    return false;
  };
  // The shared fake answers only [name="value"] and would put every menu item in a terminal.
  const realClosest = proto.closest;
  proto.closest = function (this: any, selector: string) {
    return selector === "[data-desk-terminal]" ? null : realClosest.call(this, selector);
  };
  // As in Chrome, an element with visibility: hidden takes no focus, and one that takes it hears of it.
  const realFocus = proto.focus;
  proto.focus = function (this: any) {
    if (this.style?.visibility === "hidden") return;
    realFocus.call(this);
    propsOf(this)?.onFocus?.({ target: this });
  };
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  const Menu = (context.slots!.status as { render: ComponentType<any> }).render;
  await act(async () => root.render(<Menu store={store} status={null} page={null} />));
  return {
    menus: () => findAll(dom.container, (node) => node.attributes?.role === "menu"),
    item: (title: string) => find(dom.container, (node) => node.attributes?.role === "menuitem" && titleOf(node) === title),
    // A key on the page: desk's one listener (keys.ts) sees it, as Shift+F10 is pressed outside any menu.
    async pageKey(target: El, code: string, shiftKey = false) {
      (document as any).activeElement = target;
      const e: any = { code, key: code, shiftKey, metaKey: false, ctrlKey: false, altKey: false, isComposing: false, target, defaultPrevented: false };
      e.preventDefault = () => void (e.defaultPrevented = true);
      await act(async () => onPageKey(e, store, false));
      return e.defaultPrevented as boolean;
    },
    // A key on the focused element, bubbling through React's handlers and then
    // to the page's listener, unless a handler stopped it on the way.
    async press(key: string, extra: object = {}) {
      const target = focused();
      const e: any = { key, code: key, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, isComposing: false, target, defaultPrevented: false, ...extra };
      let isStopped = false;
      e.preventDefault = () => void (e.defaultPrevented = true);
      e.stopPropagation = () => void (isStopped = true);
      await act(async () => {
        for (let node = target; node && !isStopped; node = node.parentNode) {
          const handler = propsOf(node)?.onKeyDown;
          e.currentTarget = node;
          if (handler) handler(e);
        }
        if (!isStopped) onPageKey(e, store, false);
      });
      return e.defaultPrevented as boolean;
    },
    async unmount() {
      await act(async () => root.unmount());
      proto.focus = realFocus;
      proto.closest = realClosest;
      dom.uninstall();
    },
  };
}

test("Shift+F10 on a focused chat row opens the menu below it, its first item focused", async () => {
  const view = await mount();
  const row = chatRow();
  expect(await view.pageKey(row, "F10", true)).toBe(true);
  const [menu] = view.menus();
  expect(menu.style).toMatchObject({ left: "30px", top: "224px", visibility: "" });
  expect(titleOf(focused())).toBe("Open in a new pane");
  await view.unmount();
});

test("the menu key does what Shift+F10 does", async () => {
  const view = await mount();
  expect(await view.pageKey(chatRow(), "ContextMenu")).toBe(true);
  expect(titleOf(focused())).toBe("Open in a new pane");
  await view.unmount();
});

test("elsewhere the keys stay the browser's: unmarked, a text field, a terminal, nothing to show", async () => {
  const view = await mount();
  expect(await view.pageKey(new El("DIV"), "F10", true)).toBe(false);
  const field = new El("TEXTAREA");
  field.parent = chatRow();
  expect(await view.pageKey(field, "ContextMenu")).toBe(false);
  const screen = new El("DIV", { "data-desk-terminal": "" });
  screen.parent = chatRow();
  expect(await view.pageKey(screen, "ContextMenu")).toBe(false);
  expect(await view.pageKey(new El("DIV", { "data-menu": "tool", "data-thread": "t1", "data-event": "e1" }), "F10", true)).toBe(false);
  expect(await view.pageKey(chatRow(), "F10")).toBe(false);
  expect(view.menus()).toEqual([]);
  await view.unmount();
});

test("the browser's own contextmenu for the same press is taken while the menu is open", async () => {
  const view = await mount();
  const row = chatRow();
  await view.pageKey(row, "ContextMenu");
  const first = focused();
  // Chrome on Windows fires it as the menu key comes back up.
  const e: any = { shiftKey: false, isTrusted: true, target: row, clientX: 0, clientY: 0, defaultPrevented: false };
  e.preventDefault = () => void (e.defaultPrevented = true);
  await act(async () => onContextMenu(e, createStore()));
  expect(e.defaultPrevented).toBe(true);
  expect(view.menus().length).toBe(1);
  expect(focused()).toBe(first);
  await view.unmount();
});

test("Chrome's long-press contextmenu after desk's timer opened the menu puts the focus back in it", async () => {
  const view = await mount();
  const row = chatRow();
  await act(async () => void openFromTouch({ target: { kind: "chat", thread: "t5" } } as any, 40, 50, createStore()));
  expect(focused()).toBe(view.menus()[0]);
  // About 650 ms in, Chrome focuses the pressed row's link, then fires its contextmenu.
  const link = new El("A", { href: "#t-t5" });
  link.parent = row;
  link.focus();
  const e: any = { shiftKey: false, isTrusted: true, target: link, clientX: 40, clientY: 50, defaultPrevented: false };
  e.preventDefault = () => void (e.defaultPrevented = true);
  await act(async () => onContextMenu(e, createStore()));
  expect(e.defaultPrevented).toBe(true);
  expect(view.menus().length).toBe(1);
  expect(focused()).toBe(view.menus()[0]);
  await view.unmount();
});

test("Up and Down move and wrap, Home and End jump, Tab and Shift+Tab move like Down and Up", async () => {
  const view = await mount();
  await view.pageKey(chatRow(), "F10", true);
  const steps: [string, object, string][] = [
    ["ArrowDown", {}, "New chat"],
    ["End", {}, "Redact title…"],
    ["ArrowDown", {}, "Open in a new pane"],
    ["ArrowUp", {}, "Redact title…"],
    ["Home", {}, "Open in a new pane"],
    ["Tab", {}, "New chat"],
    ["Tab", { shiftKey: true }, "Open in a new pane"],
    ["Tab", { shiftKey: true }, "Redact title…"],
  ];
  for (const [key, extra, title] of steps) {
    expect(await view.press(key, extra)).toBe(true);
    expect(titleOf(focused())).toBe(title);
  }
  await view.unmount();
});

test("roving tabindex: only the focused item is in the tab order, and a disabled one stays focusable", async () => {
  const view = await mount();
  await view.pageKey(chatRow(), "F10", true);
  await view.press("End");
  const redact = view.item("Redact title…");
  expect(focused()).toBe(redact);
  expect(redact.attributes.tabindex).toBe("0");
  expect(view.item("Open in a new pane").attributes.tabindex).toBe("-1");
  expect(redact.attributes["aria-disabled"]).toBe("true");
  await view.press("Enter");
  expect(ran).toEqual([]);
  await view.unmount();
});

test("after a right-click the menu has the focus, and Down reaches the first item", async () => {
  const view = await mount();
  const e: any = { shiftKey: false, isTrusted: true, target: chatRow(), clientX: 40, clientY: 50, defaultPrevented: false };
  e.preventDefault = () => void (e.defaultPrevented = true);
  await act(async () => onContextMenu(e, createStore()));
  expect(focused()).toBe(view.menus()[0]);
  await view.press("ArrowDown");
  expect(titleOf(focused())).toBe("Open in a new pane");
  await view.unmount();
});

test("a typed letter jumps to the next item with it; letters typed quickly match a word", async () => {
  let now = 1000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const view = await mount();
  await view.pageKey(chatRow(), "F10", true);
  await view.press("a");
  expect(titleOf(focused())).toBe("Archive");
  now += 1000;
  await view.press("r");
  expect(titleOf(focused())).toBe("Redact title…");
  now += 1000;
  await view.press("r");
  expect(titleOf(focused())).toBe("Rename…");
  now += 100;
  await view.press("e");
  expect(titleOf(focused())).toBe("Rename…");
  now += 100;
  await view.press("d");
  expect(titleOf(focused())).toBe("Redact title…");
  clock.mockRestore();
  await view.unmount();
});

test("Right or Enter opens a submenu at its first item; Left and Esc close only it", async () => {
  const view = await mount();
  await view.pageKey(chatRow(), "F10", true);
  await view.press("ArrowDown");
  await view.press("ArrowRight");
  expect(view.menus().length).toBe(2);
  expect(view.item("New chat").attributes["aria-expanded"]).toBe("true");
  expect(titleOf(focused())).toBe("Right");
  await view.press("ArrowDown");
  expect(titleOf(focused())).toBe("Left");
  await view.press("ArrowLeft");
  expect(view.menus().length).toBe(1);
  expect(titleOf(focused())).toBe("New chat");
  await view.press("Enter");
  expect(titleOf(focused())).toBe("Right");
  await view.press("Escape");
  expect(view.menus().length).toBe(1);
  expect(titleOf(focused())).toBe("New chat");
  // Left on the top level has nowhere to go back to.
  await view.press("ArrowLeft");
  expect(view.menus().length).toBe(1);
  await view.unmount();
});

test("a menu opened under a resting pointer keeps its first item focused until the pointer moves", async () => {
  const view = await mount();
  await view.pageKey(chatRow(), "F10", true);
  // Chrome fires these on an element that appears under a pointer that hasn't moved.
  const still = { movementX: 0, movementY: 0 };
  for (const title of ["Archive", "New chat"]) {
    const props = propsOf(view.item(title));
    await act(async () => props.onPointerEnter?.({ ...still, currentTarget: view.item(title) }));
    await act(async () => props.onPointerMove?.({ ...still, currentTarget: view.item(title) }));
  }
  expect(titleOf(focused())).toBe("Open in a new pane");
  expect(view.menus().length).toBe(1);
  const moved = { movementX: 2, movementY: 0, currentTarget: view.item("New chat") };
  await act(async () => propsOf(view.item("New chat")).onPointerMove(moved));
  expect(titleOf(focused())).toBe("New chat");
  expect(view.menus().length).toBe(2);
  await act(async () => propsOf(view.item("Archive")).onPointerMove({ ...moved, currentTarget: view.item("Archive") }));
  expect(titleOf(focused())).toBe("Archive");
  expect(view.menus().length).toBe(1);
  await view.unmount();
});

test("Right on a submenu's item that is open already, after the pointer took the focus back to it, enters the submenu", async () => {
  const view = await mount();
  await view.pageKey(chatRow(), "F10", true);
  await view.press("ArrowDown");
  await view.press("ArrowRight");
  expect(titleOf(focused())).toBe("Right");
  const parent = view.item("New chat");
  await act(async () => propsOf(parent).onPointerMove({ movementX: 2, movementY: 0, currentTarget: parent }));
  expect(focused()).toBe(parent);
  expect(view.menus().length).toBe(2);
  for (const key of ["ArrowRight", "Enter", " "]) {
    await act(async () => propsOf(parent).onPointerMove({ movementX: 2, movementY: 0, currentTarget: parent }));
    await view.press(key);
    expect(titleOf(focused())).toBe("Right");
    expect(view.menus().length).toBe(2);
  }
  await view.unmount();
});

test("Enter and Space run an item, in a submenu too", async () => {
  const view = await mount();
  await view.pageKey(chatRow(), "F10", true);
  await view.press("Enter");
  expect(ran).toEqual(["open"]);
  expect(view.menus()).toEqual([]);
  await view.pageKey(chatRow(), "F10", true);
  await view.press("ArrowDown");
  await view.press(" ");
  await view.press("ArrowDown");
  await view.press(" ");
  expect(ran).toEqual(["open", "left"]);
  await view.unmount();
});

test("Esc closes the menu, returns the focus to the row, and never reaches Stop", async () => {
  const view = await mount();
  const row = chatRow();
  await view.pageKey(row, "F10", true);
  await view.press("ArrowDown");
  await view.press("ArrowRight");
  expect(await view.press("Escape")).toBe(true);
  expect(await view.press("Escape")).toBe(true);
  expect(view.menus()).toEqual([]);
  expect(focused()).toBe(row);
  expect(row.focused).toBe(1);
  expect(ran).toEqual([]);
  await view.unmount();
});

test("the open menu takes every key, so no desk shortcut runs behind it", async () => {
  const view = await mount();
  await view.pageKey(chatRow(), "F10", true);
  const first = focused();
  await view.press("/", { code: "Slash", altKey: true });
  expect(ran).toEqual([]);
  expect(focused()).toBe(first);
  expect(view.menus().length).toBe(1);
  await view.unmount();
});

test("typeahead: one letter steps past the current item, a word may match it", () => {
  const titles = ["Open", "Rename", "Redact", "Archive"];
  expect(typeahead(titles, -1, "o")).toBe(0);
  expect(typeahead(titles, 1, "r")).toBe(2);
  expect(typeahead(titles, 2, "r")).toBe(1);
  expect(typeahead(titles, 2, "rr")).toBe(1);
  expect(typeahead(titles, 1, "ren")).toBe(1);
  expect(typeahead(titles, 0, "RED".toLowerCase())).toBe(2);
  expect(typeahead(titles, 0, "x")).toBe(-1);
});
