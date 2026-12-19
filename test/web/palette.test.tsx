// The palette package: Mod+K opens a list of every command, typing filters
// it, and Enter or a click runs one. Esc stops a running reply.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ComponentType } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { onKeyDown } from "../../src/web/keys.ts";
import "../../src/web/packages/index.ts";
import { palette } from "../../src/web/packages/palette/index.tsx";
import { isPaletteOpen, setPaletteOpen } from "../../src/web/packages/palette/state.ts";
import { register, registeredIds, unregister, type CommandContext } from "../../src/web/slots.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
let posted: { url: string; body: unknown }[] = [];
let ran: { id: string; thread: string; args: string }[] = [];

function testCommand(id: string, title: string, extra: object = {}) {
  return { id, title, ...extra, run: async ({ thread }: CommandContext, args: string) => void ran.push({ id, thread, args }) };
}

beforeEach(() => {
  posted = [];
  ran = [];
  setPaletteOpen(false);
  (globalThis as any).location = { hash: "#t-t1", pathname: "/", search: "" };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json(url === "/api/threads" ? { id: "t2" } : { ok: true });
  }) as typeof fetch;
  register({
    id: "test-palette",
    slots: {
      command: [
        testCommand("test.tea", "Make tea"),
        testCommand("test.toast", "Make toast", { ask: "How many slices" }),
        { id: "test.chat", title: "Needs a chat", run: async () => "Open a chat first." },
        { id: "test.fail", title: "Always fails", run: async () => Promise.reject(new Error("no kettle")) },
      ],
    },
  });
});
// A palette left open would take the focus in the next file's app.
afterEach(() => {
  setPaletteOpen(false);
  unregister("test-palette");
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
});

function key(code: string, mods: { metaKey?: boolean; ctrlKey?: boolean } = {}, target: unknown = null) {
  const e = { code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods, target, isComposing: false, defaultPrevented: false };
  return Object.assign(e, { preventDefault: () => void (e.defaultPrevented = true) }) as any;
}

function find(root: any, match: (node: any) => boolean): any {
  if (match(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
  return null;
}
const propsOf = (node: any) => node[Object.keys(node).find((name) => name.startsWith("__reactProps"))!];

// Renders the palette's status item, and gives back what a person sees and does.
async function mount(store: Store) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  const Palette = (palette.slots!.status as { render: ComponentType<any> }).render;
  await act(async () => root.render(<Palette store={store} status={null} page={null} />));
  const input = () => propsOf(find(dom.container, (node) => node.tagName === "input"));
  const option = (title: string) => propsOf(find(dom.container, (node) => node.attributes?.role === "option" && node.textContent === title));
  return {
    page: dom.container,
    text: () => dom.container.textContent as string,
    options: (): string[] => (find(dom.container, (node) => node.tagName === "ul")?.childNodes ?? []).map((li: any) => li.textContent),
    node: (role: string) => find(dom.container, (node) => node.attributes?.role === role),
    press: async (keyName: string) => {
      const e = { key: keyName, defaultPrevented: false, preventDefault: () => void (e.defaultPrevented = true), nativeEvent: {} };
      await act(async () => propsOf(find(dom.container, (node) => node.attributes?.role === "dialog")).onKeyDown(e));
      return e.defaultPrevented;
    },
    type: (value: string) => act(async () => input().onChange({ target: { value } })),
    click: (title: string) => act(async () => option(title).onClick()),
    async unmount() {
      await act(async () => root.unmount());
      dom.uninstall();
    },
  };
}

test("Mod+K opens every command, typing filters them, and Enter runs the one shown", async () => {
  const view = await mount(createStore());
  expect(view.options()).toEqual([]);
  await act(async () => onKeyDown(key("KeyK", { metaKey: true }, { nodeName: "TEXTAREA" }), createStore(), true));
  expect(view.options()).toEqual(expect.arrayContaining(["Make tea", "Make toast", "Needs a chat"]));
  await view.type("make t");
  expect(view.options()).toEqual(["Make tea", "Make toast"]);
  await view.press("ArrowDown");
  await view.press("ArrowUp");
  await view.press("Enter");
  expect(ran).toEqual([{ id: "test.tea", thread: "t1", args: "" }]);
  expect(isPaletteOpen()).toBe(false);
  await view.unmount();
});

test("a command that asks for text gets what is typed next", async () => {
  const view = await mount(createStore());
  await act(async () => setPaletteOpen(true));
  await view.click("Make toast");
  expect(view.options()).toEqual([]);
  await view.type("two");
  await view.press("Enter");
  expect(ran).toEqual([{ id: "test.toast", thread: "t1", args: "two" }]);
  await view.unmount();
});

test("a command's words and a failure's words show in the palette, and Esc closes it", async () => {
  const view = await mount(createStore());
  await act(async () => setPaletteOpen(true));
  await view.click("Needs a chat");
  expect(view.text()).toContain("Open a chat first.");
  expect(isPaletteOpen()).toBe(true);
  await view.click("Always fails");
  expect(view.text()).toContain("no kettle");
  await view.press("Escape");
  expect(isPaletteOpen()).toBe(false);
  await view.unmount();
});

test("the built-in commands start a thread, and rename the URL's thread after asking for the title", async () => {
  const view = await mount(createStore());
  await act(async () => setPaletteOpen(true));
  expect(view.options()).toEqual(expect.arrayContaining(["New thread", "Settings", "Rename thread", "Archive thread", "Stop reply"]));
  await view.click("New thread");
  expect(posted).toEqual([{ url: "/api/threads", body: {} }]);
  expect(location.hash).toBe("#t-t2");
  location.hash = "#t-t1";
  await act(async () => setPaletteOpen(true));
  await view.click("Rename thread");
  await view.type("Better title");
  await view.press("Enter");
  expect(posted[1]).toEqual({ url: "/api/threads/t1/rename", body: { title: "Better title" } });
  await view.unmount();
});

test("a built-in that needs a chat says so when none is open", async () => {
  location.hash = "";
  const view = await mount(createStore());
  await act(async () => setPaletteOpen(true));
  await view.click("Archive thread");
  expect(view.text()).toContain("Open a chat first.");
  expect(posted).toEqual([]);
  await view.unmount();
});

test("closing the palette puts the caret back where it was, such as the message box", async () => {
  const view = await mount(createStore());
  const messageBox = document.createElement("textarea");
  view.page.appendChild(messageBox);
  messageBox.focus();
  await act(async () => setPaletteOpen(true));
  expect((document.activeElement as any).tagName).toBe("input");
  await view.press("Escape");
  expect(document.activeElement).toBe(messageBox);
  await view.unmount();
});

test("a second Enter while New thread is still starting makes no second thread", async () => {
  globalThis.fetch = (async (url: string) => {
    posted.push({ url, body: {} });
    await new Promise((resolve) => setTimeout(resolve, 50));
    return Response.json({ id: "t2" });
  }) as typeof fetch;
  const view = await mount(createStore());
  await act(async () => setPaletteOpen(true));
  await view.type("new thread");
  await view.press("Enter");
  await view.press("Enter");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
  expect(posted).toEqual([{ url: "/api/threads", body: {} }]);
  await view.unmount();
});

test("a screen reader hears the command the arrows reach, and Tab stays in the open palette", async () => {
  const view = await mount(createStore());
  await act(async () => setPaletteOpen(true));
  await view.type("make t");
  const combobox = () => view.node("combobox").attributes;
  const list = view.node("listbox");
  expect(view.node("dialog").attributes["aria-modal"]).toBe("true");
  expect(combobox()).toMatchObject({ "aria-expanded": "true", "aria-controls": list.attributes.id });
  await view.press("ArrowDown");
  const [, second] = list.childNodes;
  expect(second.textContent).toBe("Make toast");
  expect(combobox()["aria-activedescendant"]).toBe(second.attributes.id);
  expect(second.attributes["aria-selected"]).toBe("true");
  // Options aren't buttons, so focus can't land on one and run something else on Enter.
  expect(find(list, (node) => node.tagName === "button")).toBeNull();
  expect(await view.press("Tab")).toBe(true);
  await view.unmount();
});

test("a command's words are a status, and a failure's an alert", async () => {
  const view = await mount(createStore());
  await act(async () => setPaletteOpen(true));
  await view.click("Needs a chat");
  expect(view.node("status").textContent).toBe("Open a chat first.");
  await view.click("Always fails");
  expect(view.node("alert").textContent).toContain("no kettle");
  await view.unmount();
});

function runningStore(): Store {
  const store = createStore();
  const base = { origin: "n", thread: "t1", v: 1, at: "0000000000001-000000", epoch: 0 };
  const events = [
    { ...base, id: "e1", originSeq: 1, cursor: 1, type: "thread.created", data: { title: "T", model: "m", effort: "medium", system: "s" } },
    { ...base, id: "e2", originSeq: 2, cursor: 2, type: "execution.started", data: { executionId: "x1" } },
  ] as StoredEvent[];
  for (const event of events) store.apply({ type: "event", event });
  store.apply({ type: "synced", cursor: 2 });
  return store;
}

// A focused element as the key listener sees it: its tag, its label, and the
// popup it sits in, if any. It answers only the selectors the listener asks.
function focused(nodeName: string, label = "", inside = "") {
  return {
    nodeName,
    closest: (selector: string) => (inside && selector.includes(inside) ? {} : null),
    matches: (selector: string) => selector === `${nodeName.toLowerCase()}[aria-label="${label}"]`,
  };
}
const messageBox = focused("TEXTAREA", "Message");

test("Esc in the message box, or with no text field focused, stops a running reply", async () => {
  const esc = key("Escape", {}, messageBox);
  onKeyDown(esc, runningStore(), true);
  onKeyDown(key("Escape", {}, focused("BODY")), runningStore(), true);
  await Promise.resolve();
  expect(esc.defaultPrevented).toBe(true);
  expect(posted.map((each) => each.url)).toEqual(["/api/threads/t1/stop", "/api/threads/t1/stop"]);
});

test("Esc in another field, or in an open menu or confirm step, belongs there and stops nothing", async () => {
  const places = [focused("INPUT", "Reason", "form"), focused("INPUT", "Title"), focused("SUMMARY", "Tab menu", "details[open]"), focused("BUTTON", "", "[role=menu]")];
  for (const place of places) {
    const esc = key("Escape", {}, place);
    onKeyDown(esc, runningStore(), true);
    expect(esc.defaultPrevented).toBe(false);
  }
  await Promise.resolve();
  expect(posted).toEqual([]);
});

test("Esc stops nothing while no reply runs, while the palette is open, or once a panel took it", async () => {
  const idle = key("Escape", {}, messageBox);
  onKeyDown(idle, createStore(), true);
  const taken = key("Escape");
  taken.preventDefault();
  onKeyDown(taken, runningStore(), true);
  setPaletteOpen(true);
  onKeyDown(key("Escape"), runningStore(), true);
  await Promise.resolve();
  expect(idle.defaultPrevented).toBe(false);
  expect(posted).toEqual([]);
});

// Hide and Show use the same switch as Settings: the file is saved, and the
// package leaves or returns on the page the palette is on.
test("Hide and Show entries switch a package on this page and save the list", async () => {
  const sent: { method: string; body?: any }[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    sent.push({ method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json({ file: { disabledPackages: [] } });
  }) as typeof fetch;
  const view = await mount(createStore());
  await act(async () => setPaletteOpen(true));
  expect(view.options()).toContain("Hide machines");
  // Never offered: Settings, threads and the guard-rail packages.
  for (const id of ["settings", "threads", "guard-rails", "env-files", "yolo"]) expect(view.options()).not.toContain(`Hide ${id}`);
  await view.click("Hide machines");
  expect(sent.at(-1)).toEqual({ method: "PUT", body: { settings: { disabledPackages: ["machines"] } } });
  expect(registeredIds()).not.toContain("machines");

  await act(async () => setPaletteOpen(true));
  expect(view.options()).toContain("Show machines");
  expect(view.options()).not.toContain("Hide machines");
  await view.click("Show machines");
  expect(registeredIds()).toContain("machines");
  await view.unmount();
});
