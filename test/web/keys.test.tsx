// The core key listener: a keybinding contribution runs its command, never
// while typing unless it says so, and never a key a panel already handled.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { matchesKeys, onKeyDown } from "../../src/web/keys.ts";
import { register, unregister, type CommandContext } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
let ran: { id: string; thread: string }[] = [];
let allowed = true;

function testCommand(id: string) {
  return { id, title: id, run: async ({ thread }: CommandContext) => void ran.push({ id, thread }) };
}

beforeEach(() => {
  ran = [];
  allowed = true;
  (globalThis as any).location = { hash: "#t-abc", pathname: "/", search: "" };
  register({
    id: "test-keys",
    slots: {
      command: [testCommand("test.plain"), testCommand("test.typing"), testCommand("test.when"), testCommand("test.terminal")],
      keybinding: [
        { keys: "Mod+J", command: "test.plain" },
        { keys: "Ctrl+J", command: "test.typing", inInputs: true },
        { keys: "Alt+K", command: "test.typing", inInputs: true },
        { keys: "Mod+Shift+J", command: "test.when", when: () => allowed },
        { keys: "Mod+Shift+U", command: "test.typing", inInputs: true },
        { keys: "Mod+Shift+Y", command: "test.terminal", inInputs: true, inTerminals: true },
      ],
    },
  });
});
afterEach(() => {
  unregister("test-keys");
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
});

type Mods = { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean };

function keyEvent(code: string, mods: Mods = {}, target: unknown = null) {
  return {
    code,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
    target,
    isComposing: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  } as any;
}

const textarea = { nodeName: "TEXTAREA" };
const press = (e: any) => onKeyDown(e, createStore(), true);

test("a contributed binding runs its command on the URL's thread, and the browser doesn't get the key", async () => {
  const e = keyEvent("KeyJ", { metaKey: true });
  press(e);
  await Promise.resolve();
  expect(ran).toEqual([{ id: "test.plain", thread: "abc" }]);
  expect(e.defaultPrevented).toBe(true);
});

test("a key typed into a text field runs nothing unless its binding takes inputs", async () => {
  const plain = keyEvent("KeyJ", { metaKey: true }, textarea);
  press(plain);
  press(keyEvent("KeyJ", { ctrlKey: true }, textarea));
  await Promise.resolve();
  expect(ran.map((each) => each.id)).toEqual(["test.typing"]);
  expect(plain.defaultPrevented).toBe(false);
});

test("Option in a text field on a Mac types a character, even for a binding that takes inputs", async () => {
  const typed = keyEvent("KeyK", { altKey: true }, textarea);
  press(typed);
  await Promise.resolve();
  expect(ran).toEqual([]);
  expect(typed.defaultPrevented).toBe(false);
  onKeyDown(keyEvent("KeyK", { altKey: true }, textarea), createStore(), false);
  press(keyEvent("KeyK", { altKey: true }));
  await Promise.resolve();
  expect(ran.map((each) => each.id)).toEqual(["test.typing", "test.typing"]);
});

test("a key a focused panel already handled, or a when that says no, is left alone", async () => {
  const handled = keyEvent("KeyJ", { metaKey: true });
  handled.preventDefault();
  press(handled);
  allowed = false;
  const refused = keyEvent("KeyJ", { metaKey: true, shiftKey: true });
  press(refused);
  await Promise.resolve();
  expect(ran).toEqual([]);
  expect(refused.defaultPrevented).toBe(false);
});

test("Mod is Cmd on macOS and Ctrl elsewhere, and the modifiers must match exactly", () => {
  expect(matchesKeys("Mod+K", keyEvent("KeyK", { metaKey: true }), true)).toBe(true);
  expect(matchesKeys("Mod+K", keyEvent("KeyK", { ctrlKey: true }), true)).toBe(false);
  expect(matchesKeys("Mod+K", keyEvent("KeyK", { ctrlKey: true }), false)).toBe(true);
  expect(matchesKeys("Mod+K", keyEvent("KeyK", { ctrlKey: true, shiftKey: true }), false)).toBe(false);
  expect(matchesKeys("Escape", keyEvent("Escape"), true)).toBe(true);
});

test("keys match by where they are, so Alt+W on a Mac is still W", () => {
  expect(matchesKeys("Alt+W", keyEvent("KeyW", { altKey: true }), true)).toBe(true);
  expect(matchesKeys("Alt+[", keyEvent("BracketLeft", { altKey: true }), true)).toBe(true);
  expect(matchesKeys("Alt+3", keyEvent("Digit3", { altKey: true }), true)).toBe(true);
  expect(matchesKeys("Mod+\\", keyEvent("Backslash", { metaKey: true }), true)).toBe(true);
});

// xterm.js types through a textarea inside the box marked data-desk-terminal.
const terminalTextarea = { nodeName: "TEXTAREA", closest: (selector: string) => (selector === "[data-desk-terminal]" ? {} : null) };

test("inside a terminal Ctrl and Alt keys are the program's, unless a binding says inTerminals", async () => {
  const offMac = (e: any) => onKeyDown(e, createStore(), false);
  const ctrlJ = keyEvent("KeyJ", { ctrlKey: true }, terminalTextarea);
  offMac(ctrlJ);
  offMac(keyEvent("KeyK", { altKey: true }, terminalTextarea));
  press(keyEvent("KeyK", { altKey: true, metaKey: false }, terminalTextarea));
  await Promise.resolve();
  expect(ran).toEqual([]);
  expect(ctrlJ.defaultPrevented).toBe(false);

  const leave = keyEvent("KeyY", { ctrlKey: true, shiftKey: true }, terminalTextarea);
  offMac(leave);
  await Promise.resolve();
  expect(ran.map((each) => each.id)).toEqual(["test.terminal"]);
  expect(leave.defaultPrevented).toBe(true);
});

test("on a Mac, Cmd keys inside a terminal stay desk's, since terminals never send Cmd", async () => {
  press(keyEvent("KeyU", { metaKey: true, shiftKey: true }, terminalTextarea));
  press(keyEvent("KeyY", { metaKey: true, shiftKey: true }, terminalTextarea));
  // Off a Mac, Ctrl+Shift+U is Mod's key, but inside a terminal it is the program's.
  onKeyDown(keyEvent("KeyU", { ctrlKey: true, shiftKey: true }, terminalTextarea), createStore(), false);
  await Promise.resolve();
  expect(ran.map((each) => each.id)).toEqual(["test.typing", "test.terminal"]);
});

test("Backquote is a key name, for Ctrl+Shift+`", () => {
  expect(matchesKeys("Ctrl+Shift+`", keyEvent("Backquote", { ctrlKey: true, shiftKey: true }), true)).toBe(true);
  expect(matchesKeys("Ctrl+Shift+`", keyEvent("Backquote", { ctrlKey: true }), true)).toBe(false);
});

test("the app listens for keys once it is on the page", async () => {
  const dom = installDom();
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: () => null, setItem() {} };
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={createStore()} />));
    const isMac = navigator.platform.startsWith("Mac");
    const e = Object.assign(new Event("keydown", { cancelable: true }), { code: "KeyJ", metaKey: isMac, ctrlKey: !isMac, altKey: false, shiftKey: false });
    await act(async () => void window.dispatchEvent(e));
    expect(ran).toEqual([{ id: "test.plain", thread: "abc" }]);
    await act(async () => root.unmount());
  } finally {
    delete (globalThis as any).matchMedia;
    delete (globalThis as any).localStorage;
    dom.uninstall();
  }
});
