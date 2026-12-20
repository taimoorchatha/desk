// The rows of a menu: groups in order with separators, submenus, hidden and
// disabled items, keys beside commands, and broken contributions left out alone.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { buildMenu, shortcutText, type ItemRow, type Registry, type Row } from "../../src/web/packages/context/build.ts";
import type { MenuItem, Picked } from "../../src/web/packages/context/item.ts";
import type { CommandContext } from "../../src/web/slots.tsx";

const base = { store: {}, thread: "t1" } as unknown as CommandContext;
const element = {} as Element;
const chat = (thread = "t1"): Picked => ({ target: { kind: "chat", thread }, element });
const run = () => undefined;
const item = (id: string, extra: Partial<MenuItem> = {}): MenuItem => ({ on: "chat", id, title: id, run, ...extra });

function registry(items: MenuItem[], extra: Partial<Registry> = {}): Registry {
  return { items, commands: new Set(), bindings: [], ...extra };
}

// A row's title, "-" for a separator, and a submenu's rows in brackets.
function shape(rows: Row[]): string[] {
  return rows.map((row) => (row.kind === "separator" ? "-" : row.children.length ? `${row.title} [${shape(row.children).join(" ")}]` : row.title));
}

let errors: ReturnType<typeof spyOn>;
beforeEach(() => {
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => errors.mockRestore());

test("groups come in the spec's order with a separator between, unknown ones last in registration order", () => {
  const items = [
    item("zeta", { group: "zeta" }),
    item("archive", { group: "danger" }),
    item("loose"),
    item("rename", { group: "edit" }),
    item("open", { group: "open" }),
    item("copy-a", { group: "copy" }),
    item("copy-b", { group: "copy" }),
  ];
  expect(shape(buildMenu(chat(), base, registry(items)))).toEqual(["open", "-", "copy-a", "copy-b", "-", "rename", "-", "archive", "-", "zeta", "-", "loose"]);
});

test("only the target's kind of item shows", () => {
  const items = [item("for-chat"), item("for-tab", { on: "tab" })];
  expect(shape(buildMenu(chat(), base, registry(items)))).toEqual(["for-chat"]);
});

test("a submenu holds its items; with none visible, or an item under a missing one, they are gone", () => {
  const items = [
    item("New chat", { run: undefined, submenu: true, group: "new" }),
    item("Right", { under: "New chat" }),
    item("Left", { under: "New chat", hidden: () => true }),
    item("Empty", { run: undefined, submenu: true }),
    item("Gone", { under: "Empty", hidden: () => true }),
    item("Orphan", { under: "nobody" }),
    item("Not a submenu", { group: "edit" }),
    item("Under a plain item", { under: "Not a submenu" }),
  ];
  expect(shape(buildMenu(chat(), base, registry(items)))).toEqual(["New chat [Right]", "-", "Not a submenu"]);
});

test("a hidden item is gone; a disabled one stays with its reason", () => {
  const items = [item("hidden", { hidden: () => true }), item("disabled", { disabled: () => "Not now." }), item("fine", { disabled: () => null })];
  const rows = buildMenu(chat(), base, registry(items)) as ItemRow[];
  expect(rows.map((row) => [row.title, row.disabled])).toEqual([
    ["disabled", "Not now."],
    ["fine", null],
  ]);
});

test("an item naming a command that is off is hidden", () => {
  const items = [item("on", { run: undefined, command: "x.on" }), item("off", { run: undefined, command: "x.off" })];
  expect(shape(buildMenu(chat(), base, registry(items, { commands: new Set(["x.on"]) })))).toEqual(["on"]);
});

test("an item needs exactly one of command, run or submenu", () => {
  const items = [item("none", { run: undefined }), item("two", { command: "x.on" }), item("one")];
  expect(shape(buildMenu(chat(), base, registry(items, { commands: new Set(["x.on"]) })))).toEqual(["one"]);
});

test("the later of two items with one id is dropped, and said once", () => {
  const items = [item("same", { title: "first" }), item("same", { title: "second" })];
  expect(shape(buildMenu(chat(), base, registry(items)))).toEqual(["first"]);
  buildMenu(chat(), base, registry(items));
  const said = errors.mock.calls.filter((call: unknown[]) => String(call[0]).includes("second item named same"));
  expect(said.length).toBe(1);
});

test("an item whose title, hidden or disabled throws is left out alone", () => {
  const boom = () => {
    throw new Error("boom");
  };
  const items = [item("a", { title: boom }), item("b", { hidden: boom }), item("c", { disabled: boom }), item("d")];
  expect(shape(buildMenu(chat(), base, registry(items)))).toEqual(["d"]);
  expect(errors).toHaveBeenCalled();
});

test("items see the target's thread, or the URL's for a pane and a terminal tab", () => {
  const seen: string[] = [];
  const title = (ctx: { thread: string }) => (seen.push(ctx.thread), "x");
  const items = (["chat", "tab", "pane", "message"] as const).map((on) => item(`i-${on}`, { on, title }));
  const reg = registry(items);
  buildMenu(chat("t7"), base, reg);
  buildMenu({ target: { kind: "tab", key: "t8", leaf: "l" }, element }, base, reg);
  buildMenu({ target: { kind: "tab", key: "terminal:a", leaf: "l" }, element }, base, reg);
  buildMenu({ target: { kind: "pane", leaf: "" }, element }, base, reg);
  buildMenu({ target: { kind: "message", thread: "t9", event: "e" }, element }, base, reg);
  expect(seen).toEqual(["t7", "t8", "t1", "t1", "t9"]);
});

test("a selection's items come first, then a separator and its message's, which act on the message", () => {
  const items = [item("Copy", { on: "selection", group: "copy" }), item("Branch", { on: "message", title: (ctx) => `Branch ${ctx.picked.target.kind} in ${ctx.thread}` })];
  const message: Picked = { target: { kind: "message", thread: "t3", event: "e" }, element };
  const picked: Picked = { target: { kind: "selection", text: "hi" }, element, within: message };
  expect(shape(buildMenu(picked, base, registry(items)))).toEqual(["Copy", "-", "Branch message in t3"]);
  const onlyMessage = [items[1]!];
  expect(shape(buildMenu(picked, base, registry(onlyMessage)))).toEqual(["Branch message in t3"]);
});

test("a command item shows the first binding's key, except beside another chat", () => {
  const items = [item("Close", { run: undefined, command: "panes.close" })];
  const bindings = [{ keys: "Alt+W", command: "panes.close" }, { keys: "Mod+W", command: "panes.close" }];
  const reg = registry(items, { commands: new Set(["panes.close"]), bindings });
  const [open] = buildMenu(chat("t1"), base, reg, false) as ItemRow[];
  expect(open!.shortcut).toEqual({ text: "Alt+W", aria: "Alt+W" });
  const [other] = buildMenu(chat("t2"), base, reg, false) as ItemRow[];
  expect(other!.shortcut).toBeNull();
});

test("keys read as a Mac shows them on a Mac and as written elsewhere", () => {
  expect(shortcutText("Alt+Shift+/", true)).toEqual({ text: "⌥⇧/", aria: "Alt+Shift+/" });
  expect(shortcutText("Alt+Shift+/", false)).toEqual({ text: "Alt+Shift+/", aria: "Alt+Shift+/" });
  expect(shortcutText("Mod+Shift+K", true)).toEqual({ text: "⇧⌘K", aria: "Meta+Shift+K" });
  expect(shortcutText("Mod+K", false)).toEqual({ text: "Ctrl+K", aria: "Control+K" });
  expect(shortcutText("Shift+F10", true)).toEqual({ text: "⇧F10", aria: "Shift+F10" });
});
