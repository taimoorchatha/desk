import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { type Item, type Layout, leaves } from "../../src/web/packages/panes/layout.ts";
import { terminal as terminalPackage } from "../../src/web/packages/terminal/index.ts";
import { terminalCloser } from "../../src/web/packages/terminal/close.ts";
import { refreshTerminals } from "../../src/web/packages/terminal/status.tsx";
import { contributionsOf, type Command, type DeskPackage, packageDefinition, putBack, register, registeredIds, unregister } from "../../src/web/slots.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

// A chat's pane above a terminal's pane, the terminal's focused. The terminal
// package's panel is a stand-in, but its closer is the real one.
const standIn = { id: "fake-terminal", slots: { panel: { kind: "terminal", render: () => <p>shell</p> }, "panes.tab-close": terminalCloser } };
let realTerminal: DeskPackage | undefined;
beforeAll(() => {
  if (registeredIds().includes("terminal")) realTerminal = packageDefinition("terminal");
  unregister("terminal");
  register(standIn);
});
afterAll(() => {
  unregister("fake-terminal");
  if (realTerminal) putBack(realTerminal);
});

const saved = new Map<string, string>();
const calls: string[] = [];
let listed: { id: string; folder: string; title: string; state: string }[] = [];
const realFetch = globalThis.fetch;
beforeEach(async () => {
  saved.clear();
  calls.length = 0;
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  (globalThis as any).history = { replaceState() {} };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "/api/terminals" && !init?.method) return Response.json(listed);
    return new Response("{}", { status: url === "/api/status" ? 500 : 200 });
  }) as typeof fetch;
  listed = [{ id: "a1", folder: "/work/desk", title: "", state: "running" }];
  await refreshTerminals();
});
afterEach(() => {
  delete (globalThis as any).location;
  delete (globalThis as any).history;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
  globalThis.fetch = realFetch;
});

const chat: Item = { kind: "chat", thread: "t1" };
const terminal: Item = { kind: "terminal", id: "a1", folder: "/work/desk" };
const leaf = (id: string, item: Item) => ({ type: "leaf" as const, id, tabs: [item], active: 0 });
function layout(): Layout {
  const root = { type: "split" as const, id: "s", direction: "column" as const, ratio: 0.65, first: leaf("c", chat), second: leaf("x", terminal) };
  return { root, main: "c", focused: "x" };
}

function storeWithChat(): Store {
  const store = createStore();
  const data = { title: "Title t1", model: "m", effort: "medium", system: "s" };
  store.apply({ type: "event", event: { id: "e1", origin: "n", originSeq: 1, thread: "t1", type: "thread.created", v: 1, at: "1", epoch: 0, data, cursor: 1 } });
  return store;
}

// Finds the elements `match` picks and returns the props React gave each.
function propsOf(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (match(node)) found.push(node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!]);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}
const labelled = (label: string) => (node: any) => node.attributes?.["aria-label"] === label;
const buttonSaying = (text: string) => (node: any) => node.tagName === "button" && node.textContent === text;
const terminalTab = (node: any) => /^tab( active)?$/.test(node.attributes?.class ?? "") && node.textContent.includes("desk");

async function mounted(check: (container: any) => Promise<void>) {
  saved.set("desk.panes", JSON.stringify(layout()));
  const dom = installDom();
  // Closing puts the caret in the next pane's message box, which the fake DOM can't find.
  (document as any).querySelector = () => null;
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={storeWithChat()} />));
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    // Closing a tab queues a focus move on a timer; let it run while the fake
    // DOM is still here, or it throws into whichever test runs next.
    await new Promise((resolve) => setTimeout(resolve, 0));
    dom.uninstall();
  }
}

const deleted = () => calls.filter((call) => call.startsWith("DELETE "));
const tabsLeft = () => leaves(JSON.parse(saved.get("desk.panes")!).root).map((each) => each.tabs.map((tab: Item) => (tab.kind === "chat" ? tab.thread : tab.id)));

test("the x on a running terminal asks, and No keeps the shell and the tab", async () => {
  await mounted(async (page) => {
    const [x] = propsOf(page, labelled("Close terminal desk"));
    await act(async () => x.onClick());
    expect(propsOf(page, labelled("End terminal desk?")).length).toBe(1);
    const [keep] = propsOf(page, buttonSaying("No"));
    await act(async () => keep.onClick());
    expect(propsOf(page, labelled("Close terminal desk")).length).toBe(1);
    expect(deleted()).toEqual([]);
  });
  expect(tabsLeft()).toEqual([["t1"], ["a1"]]);
});

test("Yes ends the shell and closes the tab", async () => {
  await mounted(async (page) => {
    await act(async () => propsOf(page, labelled("Close terminal desk"))[0].onClick());
    expect(deleted()).toEqual([]);
    await act(async () => propsOf(page, buttonSaying("Yes"))[0].onClick());
  });
  expect(deleted()).toEqual(["DELETE /api/terminals/a1"]);
  expect(tabsLeft()).toEqual([["t1"]]);
});

test("Esc in the question keeps the shell", async () => {
  await mounted(async (page) => {
    await act(async () => propsOf(page, labelled("Close terminal desk"))[0].onClick());
    await act(async () => propsOf(page, labelled("End terminal desk?"))[0].onKeyDown({ key: "Escape", stopPropagation() {} }));
    expect(propsOf(page, labelled("End terminal desk?")).length).toBe(0);
  });
  expect(deleted()).toEqual([]);
});

test("middle-click, the tab menu and the Close tab command ask too", async () => {
  await mounted(async (page) => {
    const askedAfter = async (close: () => unknown) => {
      await act(async () => void close());
      const isAsking = propsOf(page, labelled("End terminal desk?")).length === 1;
      await act(async () => propsOf(page, buttonSaying("No"))[0]?.onClick());
      return isAsking;
    };
    const [tab] = propsOf(page, terminalTab);
    expect(await askedAfter(() => tab.onAuxClick({ button: 1 }))).toBe(true);
    // auxclick also fires for the right button.
    expect(await askedAfter(() => tab.onAuxClick({ button: 2 }))).toBe(false);
    const menuClose = propsOf(page, buttonSaying("Close"))[1];
    expect(await askedAfter(() => menuClose.onClick())).toBe(true);
    const close = (contributionsOf("command") as Command[]).find((each) => each.id === "panes.close")!;
    expect(await askedAfter(() => close.run({ store: storeWithChat(), thread: "" }, ""))).toBe(true);
  });
  expect(deleted()).toEqual([]);
});

test("a terminal that has exited closes at once and is ended on desk to free its output", async () => {
  listed = [{ id: "a1", folder: "/work/desk", title: "", state: "exited" }];
  await refreshTerminals();
  await mounted(async (page) => {
    await act(async () => propsOf(page, labelled("Close terminal desk"))[0].onClick());
    expect(propsOf(page, labelled("End terminal desk?")).length).toBe(0);
  });
  expect(deleted()).toEqual(["DELETE /api/terminals/a1"]);
  expect(tabsLeft()).toEqual([["t1"]]);
});

test("a restarted tab ends the newest shell, not the id the tab was saved with", async () => {
  saved.set("desk.terminal.restarts", JSON.stringify({ a1: "b2" }));
  listed = [{ id: "b2", folder: "/work/desk", title: "", state: "running" }];
  await refreshTerminals();
  await mounted(async (page) => {
    await act(async () => propsOf(page, labelled("Close terminal desk"))[0].onClick());
    await act(async () => propsOf(page, buttonSaying("Yes"))[0].onClick());
  });
  expect(deleted()).toEqual(["DELETE /api/terminals/b2"]);
});

// The list is read every 5 s, so a shell started since (here, by a Restart in
// another browser tab, which moves the shared 'a1' -> 'b2' entry) is not in it.
// Desk can't say it has exited, so the question is asked.
test("a restarted tab's shell that the cached list doesn't show yet is asked about, not ended", async () => {
  saved.set("desk.terminal.restarts", JSON.stringify({ a1: "b2" }));
  listed = [{ id: "a1", folder: "/work/desk", title: "", state: "exited" }];
  await refreshTerminals();
  await mounted(async (page) => {
    await act(async () => propsOf(page, labelled("Close terminal desk"))[0].onClick());
    expect(propsOf(page, labelled("End terminal desk?")).length).toBe(1);
    expect(deleted()).toEqual([]);
    await act(async () => propsOf(page, buttonSaying("Yes"))[0].onClick());
  });
  expect(deleted()).toEqual(["DELETE /api/terminals/b2"]);
});

test("closing a chat tab ends nothing", async () => {
  await mounted(async (page) => {
    await act(async () => propsOf(page, labelled("Close Title t1"))[0].onClick());
  });
  expect(deleted()).toEqual([]);
  expect(tabsLeft()).toEqual([["a1"]]);
});

test("a layout saved by another browser tab without the terminal ends nothing here", async () => {
  await mounted(async () => {
    saved.set("desk.panes", JSON.stringify({ ...layout(), root: leaf("c", chat), focused: "c" }));
    await act(async () => window.dispatchEvent(new Event("storage")));
  });
  expect(deleted()).toEqual([]);
});

test("the terminal package contributes the closer, so the panes never import terminal code", () => {
  expect((terminalPackage.slots as any)["panes.tab-close"]).toBe(terminalCloser);
});

test("in the list layout a terminal row's Close asks too: No keeps the shell, Yes ends it", async () => {
  (globalThis as any).matchMedia = (query: string) => ({ matches: query === "(max-width: 699px)", addEventListener() {}, removeEventListener() {} });
  await mounted(async (page) => {
    // The row's ⋯ menu is the touch route to Close.
    const inTerminalRow = (node: any): boolean => node && (node.attributes?.["data-row"] === "terminal:a1" || inTerminalRow(node.parentNode));
    const menuClose = () => propsOf(page, (node) => buttonSaying("Close")(node) && inTerminalRow(node))[0].onClick();
    await act(async () => menuClose());
    expect(propsOf(page, labelled("End terminal desk?")).length).toBe(1);
    expect(deleted()).toEqual([]);
    await act(async () => propsOf(page, buttonSaying("No"))[0].onClick());
    expect(propsOf(page, labelled("End terminal desk?")).length).toBe(0);
    expect(tabsLeft()).toEqual([["t1"], ["a1"]]);
    await act(async () => menuClose());
    await act(async () => propsOf(page, buttonSaying("Yes"))[0].onClick());
  });
  expect(deleted()).toEqual(["DELETE /api/terminals/a1"]);
  expect(tabsLeft()).toEqual([["t1"]]);
});
