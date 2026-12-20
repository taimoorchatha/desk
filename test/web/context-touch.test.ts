// The context menu on a touch screen: a 500 ms long-press opens it on a chat
// row, a tab, a tool step or a pane's empty space; on message text a
// long-press stays the browser's, which is how a phone selects words.
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { join } from "node:path";
import { act, createElement, type ComponentType } from "react";
import { context } from "../../src/web/packages/context/index.ts";
import type { Picked } from "../../src/web/packages/context/item.ts";
import { closeMenu, onContextMenu } from "../../src/web/packages/context/menu.tsx";
import { clickAfterPress, isLongPressHeld, keepsBrowserMenu, LONG_PRESS_MS, pressEnded, pressMoved, pressStarted } from "../../src/web/packages/context/touch.ts";
import { contributorsOf, packageDefinition, putBack, register, registeredIds, unregister, type DeskPackage } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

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
const chatRow = () => new El("DIV", { "data-menu": "chat", "data-thread": "t5" });
const toolStep = () => new El("DIV", { "data-menu": "tool", "data-thread": "t1", "data-event": "e2" });
function messageText(): El {
  const words = new El("P");
  words.parent = new El("DIV", { "data-menu": "message", "data-thread": "t1", "data-event": "e1" });
  return words;
}

function pointer(target: El | null, extra: object = {}): PointerEvent {
  return { pointerType: "touch", isPrimary: true, isTrusted: true, pointerId: 1, clientX: 100, clientY: 200, target, ...extra } as unknown as PointerEvent;
}

let opened: { picked: Picked; x: number; y: number }[] = [];
const open = (picked: Picked, x: number, y: number) => (opened.push({ picked, x, y }), true);

// Turned on here only if the package list hasn't, so later files still find it on.
// Other packages' items (a chat row's Archive) are set aside while this file runs
// and put back after, so the menu holds this file's items alone.
let isOurs = false;
let setAside: DeskPackage[] = [];
beforeAll(() => {
  const contributors = new Set(contributorsOf("context.menu").map((each) => each.packageId));
  contributors.delete("context");
  setAside = [...contributors].map((id) => packageDefinition(id)!);
  for (const pkg of setAside) unregister(pkg.id);
  isOurs = !registeredIds().includes("context");
  if (isOurs) register(context);
  register({ id: "test-context-touch", slots: { "context.menu": [{ on: "chat", id: "test.open", title: "Open", run: () => {} }, { on: "message", id: "test.copy", title: "Copy", run: () => {} }] } });
});
afterAll(() => {
  unregister("test-context-touch");
  if (isOurs) unregister("context");
  for (const pkg of setAside) putBack(pkg);
});
beforeEach(() => {
  opened = [];
  jest.useFakeTimers();
});
afterEach(() => {
  // A press left pending or held would leak into the next test.
  pressEnded(pointer(null));
  pressStarted(pointer(null, { pointerType: "mouse" }), open);
  closeMenu();
  jest.useRealTimers();
});

test("a 500 ms long-press on a chat row opens the menu at the finger", () => {
  pressStarted(pointer(chatRow()), open);
  jest.advanceTimersByTime(LONG_PRESS_MS - 1);
  expect(opened).toEqual([]);
  jest.advanceTimersByTime(1);
  expect(opened.map((each) => [each.picked.target, each.x, each.y])).toEqual([[{ kind: "chat", thread: "t5" }, 100, 200]]);
});

test("a tool step, a tab and a pane's empty space open on a long-press too", () => {
  const tab = new El("DIV", { "data-menu": "tab", "data-tab": "t1", "data-leaf": "a" });
  const pane = new El("DIV", { "data-menu": "pane", "data-leaf": "" });
  for (const target of [toolStep(), tab, pane]) {
    pressStarted(pointer(target), open);
    jest.advanceTimersByTime(LONG_PRESS_MS);
    pressEnded(pointer(target));
  }
  expect(opened.map((each) => each.picked.target.kind)).toEqual(["tool", "tab", "pane"]);
});

test("on message text, a link or anything unmarked a long-press stays the browser's", () => {
  const link = new El("A", { href: "https://example.com" });
  link.parent = toolStep();
  for (const target of [messageText(), link, new El("DIV")]) pressStarted(pointer(target), open);
  jest.advanceTimersByTime(LONG_PRESS_MS);
  expect(opened).toEqual([]);
});

test("moving more than 8 px, lifting, or the browser taking the touch to scroll cancels it", () => {
  pressStarted(pointer(chatRow()), open);
  pressMoved(pointer(null, { clientX: 108 }));
  pressMoved(pointer(null, { clientX: 106, clientY: 206 }));
  jest.advanceTimersByTime(LONG_PRESS_MS);
  expect(opened).toEqual([]);
  pressStarted(pointer(chatRow()), open);
  jest.advanceTimersByTime(LONG_PRESS_MS / 2);
  pressEnded(pointer(null));
  jest.advanceTimersByTime(LONG_PRESS_MS);
  expect(opened).toEqual([]);
  // Another finger moving or lifting leaves the press alone.
  pressStarted(pointer(chatRow()), open);
  pressMoved(pointer(null, { pointerId: 2, clientX: 300 }));
  pressEnded(pointer(null, { pointerId: 2 }));
  jest.advanceTimersByTime(LONG_PRESS_MS);
  expect(opened.length).toBe(1);
});

// A pane divider's drag dispatches a pointermove of its own, with no pointerId.
test("a move with no press pending is ignored, whatever its pointerId", () => {
  expect(() => pressMoved({ clientX: 300, clientY: 0 } as PointerEvent)).not.toThrow();
});

test("a mouse, a pen or a second finger starts no long-press", () => {
  pressStarted(pointer(chatRow(), { pointerType: "mouse" }), open);
  pressStarted(pointer(chatRow(), { pointerType: "pen" }), open);
  pressStarted(pointer(chatRow(), { isPrimary: false }), open);
  jest.advanceTimersByTime(LONG_PRESS_MS);
  expect(opened).toEqual([]);
});

test("the click as the finger lifts is stopped, once, so the row doesn't open its chat", () => {
  pressStarted(pointer(chatRow()), open);
  jest.advanceTimersByTime(LONG_PRESS_MS);
  expect(isLongPressHeld()).toBe(true);
  pressEnded(pointer(null));
  expect(isLongPressHeld()).toBe(false);
  const click = { defaultPrevented: false, stopped: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
  clickAfterPress(click as unknown as MouseEvent);
  expect(click).toMatchObject({ defaultPrevented: true, stopped: true });
  const next = { ...click, defaultPrevented: false, stopped: false };
  clickAfterPress(next as unknown as MouseEvent);
  expect(next).toMatchObject({ defaultPrevented: false, stopped: false });
});

test("a long-press that opened nothing lets the click through", () => {
  pressStarted(pointer(chatRow()), () => false);
  jest.advanceTimersByTime(LONG_PRESS_MS);
  expect(isLongPressHeld()).toBe(false);
  const click = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
  clickAfterPress(click as unknown as MouseEvent);
  expect(click.defaultPrevented).toBe(false);
});

test("after a touch, Chrome on Android's own contextmenu follows the same rule", () => {
  const picked = (target: El): Picked => ({ target: { kind: target.attrs["data-menu"] as "chat" }, element: target as unknown as Element }) as Picked;
  pressStarted(pointer(messageText()), open);
  expect(keepsBrowserMenu({ target: { kind: "message", thread: "t1", event: "e1" }, element: null as unknown as Element })).toBe(true);
  expect(keepsBrowserMenu(picked(chatRow()))).toBe(false);
  pressStarted(pointer(messageText(), { pointerType: "mouse" }), open);
  expect(keepsBrowserMenu({ target: { kind: "message", thread: "t1", event: "e1" }, element: null as unknown as Element })).toBe(false);
});

test("in the page: a touch on message text keeps the browser's menu, and the opening finger's moves leave desk's open", async () => {
  const dom = installDom();
  Object.assign(globalThis, { location: { hash: "#t-t1", href: "http://127.0.0.1:4000/" }, innerWidth: 1000, innerHeight: 800, getSelection: () => null });
  const proto = Object.getPrototypeOf(dom.container);
  proto.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 });
  proto.contains = function (node: any) {
    for (let each = node; each; each = each.parentNode) if (each === this) return true;
    return false;
  };
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  const store = createStore();
  const Menu = (context.slots!.status as { render: ComponentType<any> }).render;
  // An Event's isTrusted can't be set, so the page's pointerdown listeners are called by hand.
  const added = spyOn(globalThis, "addEventListener");
  await act(async () => root.render(createElement(Menu, { store, status: null, page: null })));
  const onPointerDown = added.mock.calls.filter((call) => call[0] === "pointerdown").map((call) => call[1] as (e: PointerEvent) => void);
  added.mockRestore();
  const menus = () => JSON.stringify(dom.container.textContent);

  const text = messageText();
  pressStarted(pointer(text), open);
  const e: any = { shiftKey: false, isTrusted: true, target: text, clientX: 5, clientY: 5, defaultPrevented: false };
  e.preventDefault = () => void (e.defaultPrevented = true);
  await act(async () => onContextMenu(e, store));
  expect(e.defaultPrevented).toBe(false);
  expect(menus()).toBe('""');

  // The real listeners, as the page has them: the long-press opens the menu,
  // the finger's own small moves leave it, and a new touch's move closes it.
  await act(async () => {
    for (const listener of onPointerDown) listener(pointer(chatRow(), { button: 0 }));
  });
  await act(async () => jest.advanceTimersByTime(LONG_PRESS_MS));
  expect(menus()).toBe('"Open"');
  await act(async () => void dispatchEvent(new Event("touchmove")));
  expect(menus()).toBe('"Open"');
  await act(async () => void dispatchEvent(Object.assign(new Event("pointerup"), { pointerId: 1 })));
  await act(async () => void dispatchEvent(new Event("touchmove")));
  expect(menus()).toBe('""');

  await act(async () => root.unmount());
  for (const name of ["location", "innerWidth", "innerHeight", "getSelection"]) delete (globalThis as any)[name];
  dom.uninstall();
});

test("iOS's callout is off the long-press targets and stays on message text", async () => {
  const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/context/context.css")).text();
  const rule = css.split("\n").find((line) => line.includes("-webkit-touch-callout"))!;
  for (const kind of ["chat", "tab", "tool", "pane"]) expect(rule).toContain(`[data-menu="${kind}"]`);
  expect(rule).toContain("-webkit-touch-callout: none");
  expect(rule).not.toContain("message");
});
