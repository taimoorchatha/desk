// Opening a terminal (docs/spec/terminal.md, TML): the palette's "New
// terminal", Ctrl+Shift+`, and the entry under the New thread caret. All start
// one on desk and show it in the panes; while the switch is off the palette
// says how to turn it on and the other two do nothing.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { onKeyDown } from "../../src/web/keys.ts";
import { NewTerminalEntry, openingCommands, openingKeys } from "../../src/web/packages/terminal/commands.tsx";
import { refreshTerminals } from "../../src/web/packages/terminal/status.tsx";
import { attachShell } from "../../src/web/packages/panes/keys.ts";
import { EMPTY_LAYOUT, itemKey, leaves, type Layout } from "../../src/web/packages/panes/layout.ts";
import { packageDefinition, register, registeredIds, unregister } from "../../src/web/slots.tsx";
import { byText, fakeDesk, propsOf, renderInto } from "./terminal-opening-kit.ts";

const realFetch = globalThis.fetch;
const [newTerminal] = openingCommands;
let layout: Layout;
// Other test files in the same run may have registered the real panes package.
let addedPanes = false;

beforeEach(() => {
  layout = EMPTY_LAYOUT;
  attachShell({ layout: () => layout, change: (next) => void (layout = next), close() {} });
  (globalThis as any).location = { hash: "" };
  addedPanes = !registeredIds().includes("panes");
  if (addedPanes) register({ id: "panes", slots: {} });
  register({ id: "terminal-opening", slots: { command: openingCommands, keybinding: openingKeys } });
});
afterEach(async () => {
  unregister("terminal-opening");
  if (addedPanes) unregister("panes");
  attachShell(null);
  delete (globalThis as any).location;
  fakeDesk({ on: false });
  await refreshTerminals();
  globalThis.fetch = realFetch;
});

const openTabs = () => leaves(layout.root).flatMap((leaf) => leaf.tabs.map(itemKey));
// A store that knows one chat, in the folder the terminal should open in.
const storeWith = (workspace?: string) => ({ get: () => ({ threads: new Map([["t1", { workspace }]]) }) }) as any;

function press(target: unknown = null): boolean {
  const event: any = { code: "Backquote", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, target, isComposing: false, defaultPrevented: false };
  event.preventDefault = () => void (event.defaultPrevented = true);
  (globalThis as any).location.hash = "#t-t1";
  onKeyDown(event, storeWith("/home/me/proj"), false);
  return event.defaultPrevented;
}

test("while the switch is off the palette says how to turn it on, and running it opens Settings", async () => {
  const desk = fakeDesk({ on: false });
  await refreshTerminals();
  expect(newTerminal!.title).toBe("New terminal: The terminal is off. Turn it on in Settings, Terminal.")
  expect(newTerminal!.title.toLowerCase()).toContain("new terminal");
  await newTerminal!.run({ store: storeWith(), thread: "t1" }, "");
  expect((globalThis as any).location.hash).toBe("#settings/terminal");
  expect(desk.sent.filter((sent) => sent.method === "POST")).toEqual([]);
});

test("the palette says desk's own reason for refusing, not always the off switch", async () => {
  fakeDesk({ on: false, offText: "Terminals are off in dev mode unless terminal.inDevMode is on." });
  await refreshTerminals();
  expect(newTerminal!.title).toBe("New terminal: Terminals are off in dev mode unless terminal.inDevMode is on.");
});

test("with the panes package off, nothing is started and the owner is told why", async () => {
  const panes = packageDefinition("panes")!;
  unregister("panes");
  const desk = fakeDesk({ on: true });
  await refreshTerminals();
  try {
    await expect(newTerminal!.run({ store: storeWith(), thread: "t1" }, "")).rejects.toThrow("panes package is off");
  } finally {
    register(panes);
  }
  expect(desk.sent.filter((sent) => sent.method === "POST")).toEqual([]);
});

test("opened from a page, it leaves the page and shows the terminal once the panes are back", async () => {
  attachShell(null);
  (globalThis as any).location.hash = "#settings";
  fakeDesk({ on: true });
  await refreshTerminals();
  await newTerminal!.run({ store: storeWith(), thread: "" }, "");
  expect((globalThis as any).location.hash).toBe("");
  expect(openTabs()).toEqual([]);
  attachShell({ layout: () => layout, change: (next) => void (layout = next), close() {} });
  expect(openTabs()).toEqual(["terminal:new1"]);
});

test("switched on, New terminal starts a shell in the chat's folder and shows it below the focused pane", async () => {
  const desk = fakeDesk({ on: true });
  await refreshTerminals();
  expect(newTerminal!.title).toBe("New terminal");
  await newTerminal!.run({ store: storeWith("/home/me/proj"), thread: "t1" }, "");
  expect(desk.sent.find((sent) => sent.method === "POST")?.body).toEqual({ folder: "/home/me/proj", cols: 80, rows: 24 });
  expect(openTabs()).toEqual(["terminal:new1"]);
});

test("with no chat open, the folder is left to desk's default", async () => {
  const desk = fakeDesk({ on: true });
  await refreshTerminals();
  await newTerminal!.run({ store: storeWith(), thread: "" }, "");
  expect(desk.sent.find((sent) => sent.method === "POST")?.body.folder).toBeUndefined();
});

test("a refusal throws desk's words and opens nothing", async () => {
  fakeDesk({ on: true, refuse: { status: 429, text: "6 terminals are running, the most at once." } });
  await refreshTerminals();
  await expect(newTerminal!.run({ store: storeWith(), thread: "t1" }, "")).rejects.toThrow("6 terminals are running, the most at once.");
  expect(openTabs()).toEqual([]);
});

test("Ctrl+Shift+` opens one, even from inside a terminal, and does nothing while the switch is off", async () => {
  const desk = fakeDesk({ on: true });
  await refreshTerminals();
  const inTerminal = { closest: (selector: string) => (selector === "[data-desk-terminal]" ? {} : null) };
  expect(press(inTerminal)).toBe(true);
  await act(async () => {});
  expect(desk.sent.filter((sent) => sent.method === "POST")).toHaveLength(1);
  expect(desk.sent.find((sent) => sent.method === "POST")?.body.folder).toBe("/home/me/proj");

  desk.on = false;
  await refreshTerminals();
  expect(press()).toBe(false);
  expect(desk.sent.filter((sent) => sent.method === "POST")).toHaveLength(1);
});

test("the New thread panel's entry opens in the folder the panel shows, then closes the panel", async () => {
  const desk = fakeDesk({ on: true });
  await refreshTerminals();
  let closed = 0;
  const ui = await renderInto(<NewTerminalEntry folder="/home/me/other" onDone={() => closed++} />);
  await act(async () => propsOf(byText(ui.container, "button", "New terminal")).onClick());
  expect(desk.sent.find((sent) => sent.method === "POST")?.body.folder).toBe("/home/me/other");
  expect(openTabs()).toEqual(["terminal:new1"]);
  expect(closed).toBe(1);
  await ui.done();
});

test("the entry shows desk's refusal and leaves the panel open", async () => {
  fakeDesk({ on: true, refuse: { status: 409, text: "That shell can't start." } });
  await refreshTerminals();
  let closed = 0;
  const ui = await renderInto(<NewTerminalEntry folder="/home/me/other" onDone={() => closed++} />);
  await act(async () => propsOf(byText(ui.container, "button", "New terminal")).onClick());
  expect(ui.text()).toContain("That shell can't start.");
  expect(closed).toBe(0);
  await ui.done();
});

test("the entry is not shown while the switch is off", async () => {
  fakeDesk({ on: false });
  await refreshTerminals();
  const ui = await renderInto(<NewTerminalEntry folder="/x" onDone={() => {}} />);
  expect(ui.text()).toBe("");
  await ui.done();
});
