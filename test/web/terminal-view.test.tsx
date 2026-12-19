// The terminal view (docs/spec/terminal.md, TMI): the panel of kind
// "terminal", xterm.js loaded only when a terminal is shown, the grid
// following the box, detaching while hidden, and the bar's states with
// Restart and "Take it back". xterm.js needs a real browser, so a fake stands
// in for it; the socket is a fake too.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { installDom } from "./dom.ts";

class FakeTerm {
  static all: FakeTerm[] = [];
  cols = 80;
  rows = 24;
  options: Record<string, unknown>;
  unicode = { activeVersion: "6" };
  element: unknown = null;
  focused = false;
  disposed = false;
  writes: number[] = [];
  modes = { bracketedPasteMode: false };
  keyHandler: ((event: unknown) => boolean) | null = null;
  // The screen box's listeners, which the fake DOM doesn't keep.
  boxListeners = new Map<string, (event: unknown) => void>();
  onDataHandler: (data: string) => void = () => {};
  // What the output rules (osc.ts) subscribe to.
  titleHandler: (title: string) => void = () => {};
  bellHandler: () => void = () => {};
  oscHandlers = new Map<number, (data: string) => boolean>();
  addons: unknown[] = [];
  parser = {
    registerOscHandler: (ident: number, handler: (data: string) => boolean) => {
      this.oscHandlers.set(ident, handler);
      return { dispose: () => this.oscHandlers.delete(ident) };
    },
  };
  constructor(options: Record<string, unknown>) {
    this.options = options;
    FakeTerm.all.push(this);
  }
  loadAddon(addon: unknown) {
    this.addons.push(addon);
  }
  onTitleChange(handler: (title: string) => void) {
    this.titleHandler = handler;
    return { dispose() {} };
  }
  onBell(handler: () => void) {
    this.bellHandler = handler;
    return { dispose() {} };
  }
  open(element: any) {
    this.element = element;
    element.addEventListener = (type: string, run: (event: unknown) => void) => this.boxListeners.set(type, run);
  }
  // As xterm.js does, a paste reaches the program through onData.
  paste(data: string) {
    this.onDataHandler(data);
  }
  onData(handler: (data: string) => void) {
    this.onDataHandler = handler;
  }
  onBinary() {}
  attachCustomKeyEventHandler(handler: (event: unknown) => boolean) {
    this.keyHandler = handler;
  }
  focus() {
    this.focused = true;
  }
  resize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
  }
  write(bytes: Uint8Array, done: () => void) {
    this.writes.push(bytes.length);
    done();
  }
  dispose() {
    this.disposed = true;
  }
}
// The grid the fit addon would measure in the box.
let proposed: { cols: number; rows: number } | undefined = { cols: 100, rows: 30 };
mock.module("@xterm/xterm", () => ({ Terminal: FakeTerm }));
mock.module("@xterm/addon-fit", () => ({ FitAddon: class { proposeDimensions = () => proposed } }));
mock.module("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
mock.module("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {
    constructor(public open: unknown, public hooks: unknown) {}
  },
}));

const { TerminalBar, TerminalView } = await import("../../src/web/packages/terminal/view.tsx");
const { terminal } = await import("../../src/web/packages/terminal/index.ts");
const { builtinPackages } = await import("../../src/web/packages/index.ts");

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  sent: (string | Uint8Array)[] = [];
  closedWith: [number, string] | null = null;
  onmessage?: (message: { data: unknown }) => void;
  onclose?: (event: { code: number; reason: string }) => void;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(frame: string | Uint8Array) {
    this.sent.push(frame);
  }
  close(code: number, reason: string) {
    this.closedWith = [code, reason];
    this.readyState = 3;
  }
  text(frame: unknown) {
    this.onmessage!({ data: JSON.stringify(frame) });
  }
}

let observers: (() => void)[] = [];
const stored = new Map<string, string>();
let requests: { path: string; method: string; body?: unknown }[] = [];
// Set to hold desk's answer to POST /api/terminals until the test lets it go.
let postAnswered: Promise<void> | null = null;
const realWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;

beforeEach(() => {
  FakeTerm.all = [];
  FakeSocket.all = [];
  observers = [];
  stored.clear();
  requests = [];
  postAnswered = null;
  proposed = { cols: 100, rows: 30 };
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ path, method: init?.method ?? "GET", body });
    if (init?.method === "POST") {
      await postAnswered;
      return Response.json({ id: "t9", folder: "/work", shell: "/bin/zsh" });
    }
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  Object.assign(globalThis as any, {
    location: { protocol: "http:", host: "127.0.0.1:4141" },
    localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
    getComputedStyle: () => ({ getPropertyValue: () => "Menlo, monospace" }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      constructor(fire: () => void) {
        observers.push(fire);
      }
      observe() {}
      disconnect() {}
    },
  });
});
afterEach(() => {
  globalThis.WebSocket = realWebSocket;
  globalThis.fetch = realFetch;
  for (const name of ["location", "localStorage", "getComputedStyle", "ResizeObserver", "MutationObserver"]) delete (globalThis as any)[name];
});

const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
const debounced = () => new Promise((resolve) => setTimeout(resolve, 70));

function find(root: any, matches: (node: any) => boolean): any {
  if (matches(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, matches);
    if (found) return found;
  }
  return null;
}
const button = (root: any, text: string) => find(root, (node) => node.tagName === "button" && node.textContent === text);

async function mount(props = { id: "t1", folder: "/work", autoFocus: true }) {
  const dom = installDom();
  (document.documentElement as any).getAttribute = () => null;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<TerminalView {...props} />));
  const box = find(dom.container, (node) => node.attributes?.["data-desk-terminal"] !== undefined);
  return { dom, root, box };
}

test("the terminal package draws the panel of kind terminal and is in desk's package list", () => {
  expect(terminal.slots!.panel).toEqual({ kind: "terminal", render: TerminalView });
  expect(builtinPackages).toContain(terminal);
});

test("xterm.js loads only when a terminal is shown, opens in its box fitted, and attaches", async () => {
  expect(FakeTerm.all).toEqual([]);
  const { dom, root, box } = await mount();
  try {
    const term = FakeTerm.all[0]!;
    expect(term.element).toBe(box);
    expect(term.focused).toBe(true);
    expect(term.unicode.activeVersion).toBe("11");
    expect(term.options).toMatchObject({ scrollback: 5000, fontSize: 13, lineHeight: 1, fontFamily: "Menlo, monospace" });
    expect([term.cols, term.rows]).toEqual([100, 30]);
    const socket = FakeSocket.all[0]!;
    expect(socket.url).toContain("/api/terminals/t1/socket");

    socket.readyState = 1;
    await act(async () => socket.text({ type: "ready", cols: 100, rows: 30, title: "", state: "running" }));
    expect(socket.sent).toEqual([]);
    socket.onmessage!({ data: new Uint8Array(5).buffer });
    expect(term.writes).toEqual([5]);
    await act(async () => term.onDataHandler("ls\r"));
    expect(new TextDecoder().decode(socket.sent[0] as Uint8Array)).toBe("ls\r");
    await act(async () => root.unmount());
    expect(socket.closedWith).toEqual([1000, "Hidden"]);
    expect(term.disposed).toBe(true);
  } finally {
    dom.uninstall();
  }
});

test("the view wires the terminal's keys: Option as Meta, desk's keys, and a multi-line paste that asks first", async () => {
  const { dom, root } = await mount();
  try {
    const term = FakeTerm.all[0]!;
    const socket = FakeSocket.all[0]!;
    socket.readyState = 1;
    await act(async () => socket.text({ type: "ready", cols: 100, rows: 30, title: "", state: "running" }));
    expect(term.options.macOptionIsMeta).toBe(true);
    expect(term.keyHandler).not.toBeNull();

    const paste = { clipboardData: { getData: () => "a\nb" }, preventDefault() {}, stopPropagation() {} };
    await act(async () => term.boxListeners.get("paste")!(paste));
    expect(dom.container.textContent).toContain("Paste 2 lines? Each runs as it arrives. Paste · Cancel");
    expect(socket.sent).toEqual([]);
    await act(async () => propsOf(button(dom.container, "Paste")).onClick());
    expect(new TextDecoder().decode(socket.sent[0] as Uint8Array)).toBe("a\nb");
    expect(dom.container.textContent).not.toContain("Paste 2 lines");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("a new box size resizes the grid and tells desk; a hidden box detaches and a shown one reattaches", async () => {
  const { dom, root, box } = await mount();
  try {
    const term = FakeTerm.all[0]!;
    const first = FakeSocket.all[0]!;
    first.readyState = 1;
    proposed = { cols: 120, rows: 40 };
    observers[0]!();
    await act(debounced);
    expect([term.cols, term.rows]).toEqual([120, 40]);
    expect(first.sent).toEqual([JSON.stringify({ type: "resize", cols: 120, rows: 40 })]);

    // A box too small for a grid, mid-drag, sends nothing. The real fit addon
    // never proposes under 2 columns or 1 row: it clamps a tiny box to them.
    for (const tiny of [{ cols: 2, rows: 30 }, { cols: 120, rows: 1 }, undefined]) {
      proposed = tiny;
      observers[0]!();
      await act(debounced);
      expect(first.sent).toHaveLength(1);
      expect([term.cols, term.rows]).toEqual([120, 40]);
    }

    // Set on the box itself: another test file may define clientWidth on the fake element's prototype.
    Object.defineProperty(box, "clientWidth", { value: 0, configurable: true });
    observers[0]!();
    await act(debounced);
    expect(first.closedWith).toEqual([1000, "Hidden"]);
    expect(FakeSocket.all).toHaveLength(1);

    Object.defineProperty(box, "clientWidth", { value: 600, configurable: true });
    observers[0]!();
    await act(debounced);
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1]!.url).toContain("/api/terminals/t1/socket");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("an exited terminal dims, and Restart starts a new shell in the same folder, in this tab", async () => {
  const { dom, root } = await mount();
  try {
    const first = FakeSocket.all[0]!;
    await act(async () => first.text({ type: "exited", code: 3, signal: null }));
    expect(dom.container.textContent).toContain("Exited (code 3) · Restart");
    expect(find(dom.container, (node) => node.attributes?.class === "terminal dimmed")).not.toBeNull();

    await act(async () => propsOf(button(dom.container, "Restart")).onClick());
    // keys.tsx also reads Option as Meta from /api/settings.
    expect(requests.filter((request) => request.path.startsWith("/api/terminals"))).toEqual([
      { path: "/api/terminals", method: "POST", body: { folder: "/work", cols: 100, rows: 30 } },
      { path: "/api/terminals/t1", method: "DELETE", body: undefined },
    ]);
    expect(FakeSocket.all.at(-1)!.url).toContain("/api/terminals/t9/socket");
    expect(FakeTerm.all[0]!.disposed).toBe(true);
    expect(JSON.parse(stored.get("desk.terminal.restarts")!)).toEqual({ t1: "t9" });
    expect(find(dom.container, (node) => node.attributes?.class === "terminal")).not.toBeNull();
    await act(async () => root.unmount());

    // After a reload the tab still names t1, and finds t9.
    const again = await mount();
    expect(FakeSocket.all.at(-1)!.url).toContain("/api/terminals/t9/socket");
    await act(async () => again.root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("Restart clicked twice before desk answers starts one shell, and waits disabled", async () => {
  const { dom, root } = await mount();
  try {
    await act(async () => FakeSocket.all[0]!.text({ type: "exited", code: 0, signal: null }));
    let answer = () => {};
    postAnswered = new Promise((resolve) => (answer = resolve));
    const restart = propsOf(button(dom.container, "Restart"));
    await act(async () => {
      restart.onClick();
      restart.onClick();
    });
    expect(propsOf(button(dom.container, "Restart")).disabled).toBe(true);
    await act(async () => answer());
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(1);
    expect(FakeSocket.all.at(-1)!.url).toContain("/api/terminals/t9/socket");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("taken by another tab, Take it back attaches again", async () => {
  const { dom, root } = await mount();
  try {
    await act(async () => FakeSocket.all[0]!.text({ type: "taken" }));
    expect(dom.container.textContent).toContain("Open in another tab. Take it back");
    await act(async () => propsOf(button(dom.container, "Take it back")).onClick());
    expect(FakeSocket.all).toHaveLength(2);
    expect(dom.container.textContent).not.toContain("Open in another tab");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("the bar says nothing while running, and desk's own words otherwise", () => {
  const bar = (status: any, notice: any = null) => renderToStaticMarkup(<TerminalBar status={status} notice={notice} onRestart={() => {}} onTakeBack={() => {}} />);
  expect(bar({ kind: "running" })).toBe("");
  expect(bar({ kind: "connecting" })).toBe("");
  expect(bar({ kind: "exited", code: null, signal: "SIGKILL" })).toContain("Exited (by SIGKILL) · ");
  expect(bar({ kind: "ended", text: "Ended when desk stopped" })).toContain("Ended when desk stopped · <button");
  expect(bar({ kind: "signed-out" })).toContain("Signed out.");
  // A view that couldn't load xterm.js could never show a restarted shell.
  expect(bar({ kind: "unloaded", text: "The terminal couldn't load: boom" })).toBe('<p class="terminal-bar">The terminal couldn&#x27;t load: boom</p>');
  expect(bar({ kind: "running" }, { kind: "skipped", bytes: 1.5 * (1 << 20) })).toContain("Skipped 1.5 MB of output while this tab fell behind.");
  expect(bar({ kind: "running" }, { kind: "dropped", bytes: 10 })).toContain("Input dropped: the program isn&#x27;t reading it.");
});

test("the terminal is made with desk's looks and output rules, and plain https text becomes links", async () => {
  const { dom, root } = await mount();
  try {
    const term = FakeTerm.all[0]!;
    expect(term.options).toMatchObject({ minimumContrastRatio: 1, cursorStyle: "block", windowOptions: {}, linkHandler: { allowNonHttpProtocols: false } });
    expect((term.options.theme as any).background).toBeDefined();
    const links = term.addons.find((addon: any) => addon.hooks);
    expect(links).toBeDefined();
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("a clipboard write from the program waits for the owner's Copy, and says only how long it is", async () => {
  const written: string[] = [];
  // Bun has its own navigator; deleting it would break later test files run in the same process.
  const realNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", { value: { platform: "MacIntel", clipboard: { writeText: async (text: string) => void written.push(text) } }, configurable: true });
  const { dom, root } = await mount();
  try {
    const term = FakeTerm.all[0]!;
    await act(async () => term.oscHandlers.get(52)!(`c;${btoa("secret-text")}`));
    expect(dom.container.textContent).toContain("The program wants to copy 11 characters. Copy Ignore");
    expect(dom.container.textContent).not.toContain("secret-text");
    expect(written).toEqual([]);

    await act(async () => propsOf(button(dom.container, "Copy")).onClick());
    expect(written).toEqual(["secret-text"]);
    expect(dom.container.textContent).not.toContain("wants to copy");

    await act(async () => term.oscHandlers.get(52)!(`c;${btoa("x")}`));
    await act(async () => propsOf(button(dom.container, "Ignore")).onClick());
    expect(written).toEqual(["secret-text"]);
    expect(dom.container.textContent).not.toContain("wants to copy");
    await act(async () => root.unmount());
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: realNavigator, configurable: true });
    dom.uninstall();
  }
});

test("the bell flashes the terminal for a moment and makes no sound", async () => {
  const { dom, root } = await mount();
  try {
    const flashing = () => find(dom.container, (node) => node.attributes?.class === "terminal belling") !== null;
    expect(flashing()).toBe(false);
    await act(async () => FakeTerm.all[0]!.bellHandler());
    expect(flashing()).toBe(true);
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(flashing()).toBe(false);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("a title and a directory are kept for the tab as plain text, hidden characters shown", async () => {
  const { useTerminalMarks } = await import("../../src/web/packages/terminal/osc.ts");
  const { createRoot } = await import("react-dom/client");
  const { dom, root } = await mount();
  try {
    const Probe = () => <p>{JSON.stringify(useTerminalMarks("t1"))}</p>;
    const probeBox = document.createElement("div");
    const probe = createRoot(probeBox);
    await act(async () => probe.render(<Probe />));
    await act(async () => FakeTerm.all[0]!.titleHandler("vim \u202Eevil"));
    await act(async () => FakeTerm.all[0]!.oscHandlers.get(7)!("file://host/Users/me/my%20app"));
    expect(JSON.parse((probeBox as any).textContent)).toEqual({ title: "vim [U+202E]evil", cwd: "/Users/me/my app" });
    await act(async () => probe.unmount());
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("a replay after a reload doesn't ask the owner again or flash for the bell, but live output does", async () => {
  const { dom, root } = await mount();
  try {
    const term = FakeTerm.all[0]!;
    const socket = FakeSocket.all[0]!;
    socket.readyState = 1;
    // The handlers fire while xterm.js parses the bytes, before the write is done.
    term.write = (bytes, done) => {
      term.oscHandlers.get(52)!(`c;${btoa("old-secret")}`);
      term.bellHandler();
      term.writes.push(bytes.length);
      done();
    };
    const asking = () => dom.container.textContent!.includes("wants to copy");
    const flashing = () => find(dom.container, (node) => node.attributes?.class === "terminal belling") !== null;
    await act(async () => socket.text({ type: "ready", cols: 100, rows: 30, title: "", state: "running", resync: 5 }));
    await act(async () => socket.onmessage!({ data: new Uint8Array(5).buffer }));
    expect(asking()).toBe(false);
    expect(flashing()).toBe(false);

    await act(async () => socket.onmessage!({ data: new Uint8Array(3).buffer }));
    expect(asking()).toBe(true);
    expect(flashing()).toBe(true);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("a clipboard question and a bell flash from the old shell don't carry over to the one Restart starts", async () => {
  const { dom, root } = await mount();
  try {
    const old = FakeTerm.all[0]!;
    const socket = FakeSocket.all[0]!;
    socket.readyState = 1;
    await act(async () => socket.text({ type: "ready", cols: 100, rows: 30, title: "", state: "running" }));
    await act(async () => old.oscHandlers.get(52)!(`c;${btoa("from-the-old-shell")}`));
    await act(async () => old.bellHandler());
    await act(async () => socket.text({ type: "exited", code: 3, signal: null }));
    expect(dom.container.textContent).toContain("wants to copy 18 characters");

    await act(async () => propsOf(button(dom.container, "Restart")).onClick());
    expect(FakeTerm.all).toHaveLength(2);
    expect(dom.container.textContent).not.toContain("wants to copy");
    expect(find(dom.container, (node) => node.attributes?.class?.includes("belling"))).toBeNull();
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("the terminal's tab shows the program's title, cleaned, and the folder's name when there is none", async () => {
  const { TerminalTabTitle } = await import("../../src/web/packages/terminal/tab-title.tsx");
  const { createRoot } = await import("react-dom/client");
  expect(terminal.slots!["tab.label"]).toEqual({ kind: "terminal", render: TerminalTabTitle });
  const { dom, root } = await mount();
  try {
    const tabBox = document.createElement("div");
    const tab = createRoot(tabBox);
    await act(async () => tab.render(<TerminalTabTitle id="t1" folder="/work" name="work" />));
    expect((tabBox as any).textContent).toBe(">_ work");
    await act(async () => FakeTerm.all[0]!.titleHandler("pay\u202Eevil"));
    expect((tabBox as any).textContent).toBe(">_ pay[U+202E]evil");

    // After a reload the ring may no longer hold the title; desk's ready frame still does.
    const socket = FakeSocket.all[0]!;
    socket.readyState = 1;
    await act(async () => socket.text({ type: "ready", cols: 100, rows: 30, title: "vim\u202E notes", state: "running" }));
    expect((tabBox as any).textContent).toBe(">_ vim[U+202E] notes");
    await act(async () => socket.text({ type: "ready", cols: 100, rows: 30, title: "", state: "running" }));
    expect((tabBox as any).textContent).toBe(">_ work");
    await act(async () => tab.unmount());
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("the address under a link shows as its real address, and goes when the pointer leaves", async () => {
  const { dom, root } = await mount();
  try {
    const handler = FakeTerm.all[0]!.options.linkHandler as any;
    await act(async () => handler.hover({}, "https://exаmple.com/a b"));
    expect(dom.container.textContent).toContain("https://xn--exmple-4nf.com/a%20b");
    await act(async () => handler.leave({}, "https://exаmple.com/a b"));
    expect(dom.container.textContent).not.toContain("xn--");
    await act(async () => handler.hover({}, "javascript:alert(1)"));
    expect(dom.container.textContent).not.toContain("javascript");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});
