// A terminal tab drags like a chat tab (owner request, 2026-12-20): to any
// pane's edge or onto its tabs, and any tab can be dropped on a pane showing a
// terminal. A moved terminal keeps its xterm.js screen and its socket. xterm.js
// and the socket are fakes; the real terminal view draws the panel.
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { EMPTY_LAYOUT, itemKey, leaves, moveThread, openTerminal, openThread, type Edge, type Layout, type Pane } from "../../src/web/packages/panes/layout.ts";
import { installDom } from "./dom.ts";
import { FakeFit, FakeLinks, FakeTerm } from "./terminal-kit.ts";

mock.module("@xterm/xterm", () => ({ Terminal: FakeTerm }));
mock.module("@xterm/addon-fit", () => ({ FitAddon: FakeFit }));
mock.module("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
mock.module("@xterm/addon-web-links", () => ({ WebLinksAddon: FakeLinks }));

const { App } = await import("../../src/web/app.tsx");
const { TerminalView } = await import("../../src/web/packages/terminal/view.tsx");
const { packageDefinition, putBack, register, registeredIds, unregister } = await import("../../src/web/slots.tsx");
const { createStore } = await import("../../src/web/store.ts");

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: unknown[] = [];
  closedWith: [number, string] | null = null;
  onmessage?: (message: { data: unknown }) => void;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(frame: unknown) {
    this.sent.push(frame);
  }
  close(code: number, reason: string) {
    this.closedWith = [code, reason];
  }
}

// The real terminal package also polls desk for its status bar, so only its view draws here.
const viewOnly = { id: "terminal-view-only", slots: { panel: { kind: "terminal", render: TerminalView } } };
let realTerminal: ReturnType<typeof packageDefinition>;
beforeAll(() => {
  if (registeredIds().includes("terminal")) realTerminal = packageDefinition("terminal");
  unregister("terminal");
  register(viewOnly);
});
afterAll(() => {
  unregister(viewOnly.id);
  if (realTerminal) putBack(realTerminal);
});

const saved = new Map<string, string>();
const realWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;
const GLOBALS = ["matchMedia", "localStorage", "location", "history", "getComputedStyle", "MutationObserver", "ResizeObserver"];
beforeEach(() => {
  saved.clear();
  FakeTerm.all = [];
  FakeSocket.all = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
  Object.assign(globalThis as any, {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) },
    location: { hash: "", pathname: "/", search: "", protocol: "http:", host: "127.0.0.1:4141" },
    history: { replaceState() {} },
    getComputedStyle: () => ({ getPropertyValue: () => "Menlo, monospace" }),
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
  for (const name of GLOBALS) delete (globalThis as any)[name];
});

const draw = (pane: Pane | null): string => {
  if (!pane) return "";
  if (pane.type === "leaf") return pane.tabs.map(itemKey).join(",");
  return `${pane.direction}(${draw(pane.first)} | ${draw(pane.second)})`;
};
const shape = () => draw(JSON.parse(saved.get("desk.panes")!).root);

// A chat's pane above a terminal's pane, as "New terminal" opens it.
const chatAboveTerminal = (): Layout => openTerminal(openThread(EMPTY_LAYOUT, "t1"), "a1", "/work");

test("a terminal tab moves to each edge of a pane, or into its tabs, as a chat tab does", () => {
  const layout = chatAboveTerminal();
  const chatPane = leaves(layout.root)[0]!.id;
  const expected: Record<Edge, string> = {
    left: "row(terminal:a1 | t1)",
    right: "row(t1 | terminal:a1)",
    top: "column(terminal:a1 | t1)",
    bottom: "column(t1 | terminal:a1)",
    middle: "t1,terminal:a1",
  };
  for (const [edge, drawn] of Object.entries(expected)) {
    const moved = moveThread(layout, "terminal:a1", chatPane, edge as Edge);
    expect(draw(moved.root)).toBe(drawn);
    expect(leaves(moved.root).find((leaf) => leaf.id === moved.focused)!.tabs.map(itemKey)).toContain("terminal:a1");
  }
});

// Where New terminal puts it, the terminal is its pane's only tab, so a drop
// on its own pane's edge moves the whole pane beside the one that took its place.
test("a terminal alone in its pane moves to each edge of that pane", () => {
  const layout = chatAboveTerminal();
  const terminalPane = leaves(layout.root)[1]!.id;
  const expected: Record<Exclude<Edge, "middle">, string> = {
    left: "row(terminal:a1 | t1)",
    right: "row(t1 | terminal:a1)",
    top: "column(terminal:a1 | t1)",
    bottom: "column(t1 | terminal:a1)",
  };
  for (const [edge, drawn] of Object.entries(expected)) {
    const moved = moveThread(layout, "terminal:a1", terminalPane, edge as Edge);
    expect(draw(moved.root)).toBe(drawn);
    expect(moved.focused).toBe(terminalPane);
  }
});

test("a terminal in the only pane there is stays where it is, whichever edge it drops on", () => {
  const layout = openTerminal(EMPTY_LAYOUT, "a1", "/work");
  const pane = leaves(layout.root)[0]!.id;
  for (const edge of ["left", "right", "top", "bottom", "middle"] as const) {
    expect(moveThread(layout, "terminal:a1", pane, edge).root).toEqual(layout.root);
  }
});

function created(thread: string) {
  const data = { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" };
  return { id: "e1", origin: "n", originSeq: 1, thread, type: "thread.created", v: 1, at: "1", epoch: 0, data, cursor: 1 };
}

function walk(node: any, found: any[] = []): any[] {
  found.push(node);
  node.childNodes?.forEach((child: any) => walk(child, found));
  return found;
}
const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
const sections = (container: any) => walk(container).filter((node) => node.tagName === "section");
const showsTerminal = (section: any) => walk(section).some((node) => node.attributes?.["data-desk-terminal"] !== undefined);
const paneShowing = (container: any, terminal: boolean) => propsOf(sections(container).find((each) => showsTerminal(each) === terminal));

// A drag of a pane tab, over a pane 400 by 400 pixels.
function tabDrag(key: string, clientX: number, clientY: number) {
  const dataTransfer = { types: ["application/x-desk-tab"], getData: (type: string) => (type === "application/x-desk-tab" ? key : "") };
  const box = { left: 0, top: 0, width: 400, height: 400 };
  return { dataTransfer, clientX, clientY, currentTarget: { getBoundingClientRect: () => box }, preventDefault() {}, stopPropagation() {} };
}

async function mounted(check: (container: any) => Promise<void>) {
  saved.set("desk.panes", JSON.stringify(chatAboveTerminal()));
  const store = createStore();
  store.apply({ type: "event", event: created("t1") as any });
  const dom = installDom();
  (document.documentElement as any).getAttribute = () => null;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

test("a chat tab dragged over a pane showing a terminal shows where it lands, and drops there", async () => {
  await mounted(async (container) => {
    const terminalPane = paneShowing(container, true);
    const right = tabDrag("t1", 390, 200);
    await act(async () => terminalPane.onDragOver(right));
    expect(walk(container).some((node) => node.attributes?.class === "drop-hint right")).toBe(true);
    await act(async () => terminalPane.onDrop(right));
    expect(shape()).toBe("row(terminal:a1 | t1)");
  });
});

test("a terminal dropped on its own pane's right edge moves to the chat's right, keeping its screen", async () => {
  await mounted(async (container) => {
    const right = tabDrag("terminal:a1", 390, 200);
    await act(async () => paneShowing(container, true).onDrop(right));
    expect(shape()).toBe("row(t1 | terminal:a1)");
    expect(FakeTerm.all).toHaveLength(1);
    expect(FakeSocket.all).toHaveLength(1);
  });
});

test("a terminal dragged to another pane's edge keeps its screen, its socket and what its bar said", async () => {
  await mounted(async (container) => {
    expect(FakeTerm.all).toHaveLength(1);
    const socket = FakeSocket.all[0]!;
    await act(async () => socket.onmessage!({ data: JSON.stringify({ type: "exited", code: 3, signal: null }) }));

    const left = tabDrag("terminal:a1", 10, 200);
    await act(async () => paneShowing(container, false).onDrop(left));
    expect(shape()).toBe("row(terminal:a1 | t1)");
    expect(FakeTerm.all).toHaveLength(1);
    expect(FakeTerm.all[0]!.disposed).toBe(false);
    expect(FakeSocket.all).toHaveLength(1);
    expect(socket.closedWith).toBeNull();
    expect(container.textContent).toContain("Exited (code 3) · Restart");
  });
  // Its new view owns it now, so the page going closes the screen and its socket.
  expect(FakeTerm.all[0]!.disposed).toBe(true);
  expect(FakeSocket.all[0]!.closedWith).toEqual([1000, "Hidden"]);
});

// The question stays until the owner answers it, wherever the tab goes; an answered one doesn't come back.
test("a clipboard question the owner hasn't answered is still asked after the terminal moves", async () => {
  await mounted(async (container) => {
    const term = FakeTerm.all[0]!;
    const socket = FakeSocket.all[0]!;
    await act(async () => socket.onmessage!({ data: JSON.stringify({ type: "ready", cols: 80, rows: 24, title: "", state: "running" }) }));
    await act(async () => term.oscHandlers.get(52)!(`c;${btoa("copy-me-please")}`));
    const asks = "The program wants to copy 14 characters.";
    expect(container.textContent).toContain(asks);

    await act(async () => paneShowing(container, false).onDrop(tabDrag("terminal:a1", 10, 200)));
    expect(shape()).toBe("row(terminal:a1 | t1)");
    expect(FakeSocket.all).toHaveLength(1);
    expect(container.textContent).toContain(asks);

    const ignore = walk(container).find((node) => node.tagName === "button" && node.textContent === "Ignore");
    await act(async () => propsOf(ignore).onClick());
    expect(container.textContent).not.toContain(asks);
    await act(async () => paneShowing(container, false).onDrop(tabDrag("terminal:a1", 390, 200)));
    expect(shape()).toBe("row(t1 | terminal:a1)");
    expect(container.textContent).not.toContain(asks);
  });
});
