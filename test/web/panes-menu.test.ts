// Panes' New chat, placed by a pane: the palette's five commands, which make a
// chat at once in the focused tab's folder and open it on that pane's side.
import { afterEach, beforeEach, expect, test } from "bun:test";
import "../../src/web/packages/index.ts";
import { attachShell } from "../../src/web/packages/panes/keys.ts";
import { newChatCommands } from "../../src/web/packages/panes/menu.ts";
import { activeThread, EMPTY_LAYOUT, itemKey, leaves, openBeside, openTerminal, openThread, type Layout, type Pane } from "../../src/web/packages/panes/layout.ts";
import { contributionsOf, type Command, type Keybinding } from "../../src/web/slots.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { created } from "./children-kit.tsx";

const realFetch = globalThis.fetch;
let posted: { path: string; body: unknown }[];
let current: Layout;
let narrow: boolean;
let store: Store;
let made: number;

function shape(pane: Pane | null): string {
  if (!pane) return "empty";
  if (pane.type === "leaf") return pane.tabs.map((tab, i) => (i === pane.active ? `*${itemKey(tab)}` : itemKey(tab))).join(",");
  return `${pane.direction}(${shape(pane.first)} | ${shape(pane.second)})`;
}

beforeEach(() => {
  posted = [];
  made = 0;
  narrow = false;
  (globalThis as any).location = { hash: "" };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    posted.push({ path, body: JSON.parse(String(init?.body)) });
    made += 1;
    return Response.json({ id: `n${made}` });
  }) as any;
  store = createStore();
  store.apply({ type: "event", event: created("a", "A", { workspace: "/work/a" }) });
  store.apply({ type: "event", event: created("b", "B", { workspace: "/work/b" }) });
  current = openBeside(openThread(EMPTY_LAYOUT, "a"), "b");
  attachShell({ layout: () => current, change: (next) => void (current = next), close: () => {}, narrow: () => narrow });
});

afterEach(() => {
  attachShell(null);
  globalThis.fetch = realFetch;
  delete (globalThis as any).location;
});

const command = (id: string) => newChatCommands.find((each) => each.id === id)!;
const run = (id: string) => command(id).run({ store, thread: "a" }, "");

test("the five commands are New chat on each side of the focused pane and as a tab", () => {
  expect(newChatCommands.map((each) => [each.id, each.title])).toEqual([
    ["panes.new-right", "New chat on the right"],
    ["panes.new-left", "New chat on the left"],
    ["panes.new-above", "New chat above"],
    ["panes.new-below", "New chat below"],
    ["panes.new-tab", "New chat as a tab"],
  ]);
});

test("the panes package lists them as commands, with no keys, so the palette offers them", () => {
  const ids = (contributionsOf("command") as Command[]).map((each) => each.id);
  for (const each of newChatCommands) expect(ids).toContain(each.id);
  const bound = (contributionsOf("keybinding") as Keybinding[]).map((each) => each.command);
  expect(bound.filter((id) => id.startsWith("panes.new-"))).toEqual([]);
});

test("each makes a chat in the focused chat's folder and opens it on that side of the focused pane", async () => {
  const start = current;
  const expected: [string, string][] = [
    ["panes.new-right", "row(*a | row(*b | *n1))"],
    ["panes.new-left", "row(*a | row(*n2 | *b))"],
    ["panes.new-above", "row(*a | column(*n3 | *b))"],
    ["panes.new-below", "row(*a | column(*b | *n4))"],
    ["panes.new-tab", "row(*a | b,*n5)"],
  ];
  for (const [id, drawn] of expected) {
    current = start;
    expect(await run(id)).toBeUndefined();
    expect(shape(current.root)).toBe(drawn);
    expect(activeThread(current)).toBe(`n${made}`);
  }
  expect(posted).toEqual(expected.map(() => ({ path: "/api/threads", body: { workspace: "/work/b" } })));
});

test("the folder follows the chat's current folder, and a terminal's own", async () => {
  store.apply({ type: "event", event: { ...created("b", "B"), type: "thread.workspace_changed", data: { workspace: "/moved", previous: "/work/b", by: "owner" } } });
  await run("panes.new-tab");
  current = openTerminal(current, "x1", "/term/dir");
  await run("panes.new-tab");
  expect(posted.map((each) => each.body)).toEqual([{ workspace: "/moved" }, { workspace: "/term/dir" }]);
});

test("with nothing open the chat starts in Settings' default folder, in the first pane", async () => {
  current = EMPTY_LAYOUT;
  await run("panes.new-right");
  expect(posted[0]!.body).toEqual({});
  expect(shape(current.root)).toBe("*n1");
});

test("too narrow for side-by-side panes, the four sides refuse and As a tab still works", async () => {
  narrow = true;
  for (const id of ["panes.new-right", "panes.new-left", "panes.new-above", "panes.new-below"]) {
    expect(await run(id)).toBe("The window is too narrow for panes side by side.");
  }
  expect(posted).toEqual([]);
  await run("panes.new-tab");
  expect(leaves(current.root).flatMap((leaf) => leaf.tabs.map(itemKey))).toContain("n1");
});

test("with no pane shell on the page, the new chat opens through the URL", async () => {
  attachShell(null);
  await run("panes.new-right");
  expect(location.hash).toBe("#t-n1");
});

test("a refusal from desk is thrown with its words, and nothing opens", async () => {
  globalThis.fetch = (async () => Response.json({ error: "That folder doesn't exist." }, { status: 400 })) as any;
  const before = shape(current.root);
  await expect(run("panes.new-right")).rejects.toThrow("That folder doesn't exist.");
  expect(shape(current.root)).toBe(before);
});
