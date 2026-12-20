// The touch key row (docs/spec/terminal.md, TMN): which bytes each key sends,
// the sticky Ctrl, and that the row shows only on a touch screen under 640 px.
// xterm.js and the socket are fakes, as in terminal-view.test.tsx.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { installDom } from "./dom.ts";
import { FakeFit, FakeLinks, FakeTerm, fit } from "./terminal-kit.ts";

mock.module("@xterm/xterm", () => ({ Terminal: FakeTerm }));
mock.module("@xterm/addon-fit", () => ({ FitAddon: FakeFit }));
mock.module("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
mock.module("@xterm/addon-web-links", () => ({ WebLinksAddon: FakeLinks }));

const { keyBytes, withCtrl, TouchKeys } = await import("../../src/web/packages/terminal/touch-keys.tsx");
const { TerminalView } = await import("../../src/web/packages/terminal/view.tsx");

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  binaryType = "blob";
  sent: (string | Uint8Array)[] = [];
  onmessage?: (message: { data: unknown }) => void;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(frame: string | Uint8Array) {
    this.sent.push(frame);
  }
  close() {}
  // What the program has been sent as typed text, in order.
  typed() {
    return this.sent.filter((frame) => typeof frame !== "string").map((frame) => new TextDecoder().decode(frame as Uint8Array));
  }
}

const realWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;
// matchMedia answers true to the touch-screen query only while this is set.
let isTouch = true;

beforeEach(() => {
  FakeTerm.all = [];
  FakeSocket.all = [];
  isTouch = true;
  fit.proposed = { cols: 100, rows: 30 };
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  globalThis.fetch = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
  Object.assign(globalThis as any, {
    location: { protocol: "http:", host: "127.0.0.1:4141" },
    localStorage: { getItem: () => "1", setItem() {} },
    getComputedStyle: () => ({ getPropertyValue: () => "Menlo, monospace" }),
    matchMedia: (query: string) => ({ matches: isTouch && query.includes("pointer: coarse"), addEventListener() {}, removeEventListener() {} }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  });
});
afterEach(() => {
  globalThis.WebSocket = realWebSocket;
  globalThis.fetch = realFetch;
  for (const name of ["location", "localStorage", "getComputedStyle", "matchMedia", "ResizeObserver", "MutationObserver"]) delete (globalThis as any)[name];
});

const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(root: any, matches: (node: any) => boolean): any {
  if (matches(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, matches);
    if (found) return found;
  }
  return null;
}
const button = (root: any, label: string) => find(root, (node) => node.tagName === "button" && (node.textContent === label || node.attributes?.["aria-label"] === label));

async function mount() {
  const dom = installDom();
  (document.documentElement as any).getAttribute = () => null;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<TerminalView id="t1" folder="/work" />));
  return { dom, root, term: FakeTerm.all[0]!, socket: FakeSocket.all[0]! };
}

test("each key sends the bytes a keyboard would, and the arrows follow the program's cursor-keys mode", () => {
  expect(keyBytes("Esc", false)).toBe("\x1b");
  expect(keyBytes("Tab", false)).toBe("\t");
  expect(keyBytes("Up", false)).toBe("\x1b[A");
  expect(keyBytes("Left", false)).toBe("\x1b[D");
  expect(keyBytes("Up", true)).toBe("\x1bOA");
  expect(keyBytes("Right", true)).toBe("\x1bOC");
});

test("Ctrl turns a letter into its control character, an arrow into a Ctrl+arrow, and leaves other input alone", () => {
  expect(withCtrl("c")).toBe("\x03");
  expect(withCtrl("D")).toBe("\x04");
  expect(withCtrl("[")).toBe("\x1b");
  expect(withCtrl("\x1b[A")).toBe("\x1b[1;5A");
  expect(withCtrl("\x1bOD")).toBe("\x1b[1;5D");
  expect(withCtrl("5")).toBe("5");
  expect(withCtrl("ls\r")).toBe("ls\r");
});

test("the row names its keys, and shows Ctrl as pressed while armed", () => {
  const row = (isCtrlArmed: boolean) => renderToStaticMarkup(<TouchKeys isCtrlArmed={isCtrlArmed} onCtrl={() => {}} onKey={() => {}} onDone={() => {}} />);
  expect(row(false)).toContain(">Esc</button><button>Tab</button><button aria-pressed=\"false\">Ctrl</button>");
  expect(row(false)).toContain("Done");
  expect(row(true)).toContain('aria-pressed="true"');
});

test("the row shows on a touch screen and not otherwise", async () => {
  const touch = await mount();
  try {
    expect(button(touch.dom.container, "Done")).not.toBeNull();
    await act(async () => touch.root.unmount());
  } finally {
    touch.dom.uninstall();
  }
  isTouch = false;
  const mouse = await mount();
  try {
    expect(button(mouse.dom.container, "Esc")).toBeNull();
    await act(async () => mouse.root.unmount());
  } finally {
    mouse.dom.uninstall();
  }
});

test("Esc, Tab and the arrows reach the program, in the cursor-keys mode it asked for", async () => {
  const { dom, root, term, socket } = await mount();
  try {
    await act(async () => propsOf(button(dom.container, "Esc")).onClick());
    await act(async () => propsOf(button(dom.container, "Tab")).onClick());
    await act(async () => propsOf(button(dom.container, "Up arrow")).onClick());
    term.modes.applicationCursorKeysMode = true;
    await act(async () => propsOf(button(dom.container, "Up arrow")).onClick());
    expect(socket.typed()).toEqual(["\x1b", "\t", "\x1b[A", "\x1bOA"]);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("Ctrl is sticky: the next key from the keyboard becomes a control character, then it lets go", async () => {
  const { dom, root, term, socket } = await mount();
  try {
    await act(async () => propsOf(button(dom.container, "Ctrl")).onClick());
    expect(propsOf(button(dom.container, "Ctrl"))["aria-pressed"]).toBe(true);
    await act(async () => term.onDataHandler("c"));
    expect(socket.typed()).toEqual(["\x03"]);
    expect(propsOf(button(dom.container, "Ctrl"))["aria-pressed"]).toBe(false);
    await act(async () => term.onDataHandler("c"));
    expect(socket.typed()).toEqual(["\x03", "c"]);

    // Ctrl then an arrow from the row.
    await act(async () => propsOf(button(dom.container, "Ctrl")).onClick());
    await act(async () => propsOf(button(dom.container, "Left arrow")).onClick());
    expect(socket.typed().at(-1)).toBe("\x1b[1;5D");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("a tap on the row keeps the screen's focus, so the phone's keyboard stays open", async () => {
  const { dom, root } = await mount();
  try {
    const bar = find(dom.container, (node) => node.attributes?.role === "toolbar");
    let isPrevented = false;
    propsOf(bar).onMouseDown({ preventDefault: () => (isPrevented = true) });
    expect(isPrevented).toBe(true);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("Done leaves the terminal, as the escape key does", async () => {
  const { dom, root } = await mount();
  try {
    let isFocused = false;
    const selectedTab = { focus: () => (isFocused = true) };
    (document as any).activeElement = { closest: () => ({ querySelector: () => selectedTab }) };
    await act(async () => propsOf(button(dom.container, "Done")).onClick());
    expect(isFocused).toBe(true);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});
