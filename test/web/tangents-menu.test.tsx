// The right-click menu's side-question items: about a message, and about the
// words selected in one, with the agent chat's refusal and none inside a side question.
import { afterEach, expect, test } from "bun:test";
import { buildMenu, type ItemRow, type Row } from "../../src/web/packages/context/build.ts";
import type { MenuItem, Picked } from "../../src/web/packages/context/item.ts";
import { panelKeys, panelCommands } from "../../src/web/packages/tangents/keys.ts";
import { tangentMenuItems } from "../../src/web/packages/tangents/menu.ts";
import { closePanel, panelOf } from "../../src/web/packages/tangents/state.ts";
import { createStore, type Store } from "../../src/web/store.ts";
import { created, event, feed, mainChat, topicStarted } from "./tangents-kit.tsx";

afterEach(() => closePanel("t1"));

const registry = { items: tangentMenuItems as MenuItem[], commands: new Set(panelCommands.map((command) => command.id)), bindings: panelKeys };
const element = {} as Element;
const message = (event: string, thread = "t1"): Picked => ({ target: { kind: "message", thread, event }, element });
const selection = (within: Picked | undefined): Picked => ({ target: { kind: "selection", text: "Rex" }, element, within });
const rowsOf = (store: Store, picked: Picked, thread = "t1"): Row[] => buildMenu(picked, { store, thread }, registry);
const itemsOf = (rows: Row[]) => rows.filter((row): row is ItemRow => row.kind === "item");

test("a reply and your message can be asked about; nothing else in a chat can", () => {
  const store = createStore();
  mainChat(store);
  feed(store, [event("t1", "msg.user", { text: "from a peer", clientId: "c7", from: { peer: "t9" } }, "peer1")]);
  expect(itemsOf(rowsOf(store, message("a1"))).map((row) => row.title)).toEqual(["Ask on the side about this"]);
  expect(itemsOf(rowsOf(store, message("q1"))).map((row) => row.title)).toEqual(["Ask on the side about this"]);
  expect(rowsOf(store, message("peer1"))).toEqual([]);
  expect(rowsOf(store, message("missing"))).toEqual([]);
});

test("asking about a message opens the panel with the message quoted, up to 2,000 characters", async () => {
  const store = createStore();
  mainChat(store);
  const [row] = itemsOf(rowsOf(store, message("a1")));
  await row!.item.run!(row!.ctx, "");
  expect(panelOf("t1")).toMatchObject({ open: true, focus: true, quote: { event: "a1", text: "Rex is a fine name" } });

  feed(store, [event("t1", "msg.user", { text: "x".repeat(5000), clientId: "c8" }, "long")]);
  const [long] = itemsOf(rowsOf(store, message("long")));
  await long!.item.run!(long!.ctx, "");
  expect(panelOf("t1").quote!.text).toHaveLength(2000);
});

test("inside a side question's own thread neither item shows", () => {
  const store = createStore();
  mainChat(store);
  topicStarted(store, "b1", "btw", "why?");
  expect(rowsOf(store, message("q1", "b1"), "b1")).toEqual([]);
  expect(rowsOf(store, selection(message("q1", "b1")), "b1")).toEqual([]);
});

test("on an agent chat both are disabled with tangents' own refusal", () => {
  const store = createStore();
  feed(store, [event("t1", "thread.created", { ...created, provider: "kiro" }), event("t1", "msg.user", { text: "hi", clientId: "c1" }, "q1")]);
  const refusal = "This chat runs on Kiro, which keeps its own history, so it can't take a side question or subtask.";
  expect(itemsOf(rowsOf(store, message("q1"))).map((row) => row.disabled)).toEqual([refusal]);
  expect(itemsOf(rowsOf(store, selection(message("q1")))).map((row) => row.disabled)).toEqual([refusal, refusal]);
});

test("a selection inside a message offers Ask about the selection with its key; a selection elsewhere does not", () => {
  const store = createStore();
  mainChat(store);
  const [row] = itemsOf(rowsOf(store, selection(message("a1")), "t1"));
  expect(row!.title).toBe("Ask on the side about the selection");
  expect(row!.item.command).toBe("tangents.selection");
  expect(row!.shortcut?.aria).toBe("Alt+Shift+/");
  expect(rowsOf(store, selection(undefined))).toEqual([]);
  expect(rowsOf(store, selection({ target: { kind: "chat", thread: "t1" }, element }))).toEqual([]);
});

test("a selection's menu lists the message's items after its own", () => {
  const store = createStore();
  mainChat(store);
  const rows = rowsOf(store, selection(message("a1")));
  expect(rows.map((row) => (row.kind === "item" ? row.title : "-"))).toEqual(["Ask on the side about the selection", "-", "Ask on the side about this"]);
});

test("a selection inside a message the chat doesn't hold, or one with no words, is not offered a quote", () => {
  const store = createStore();
  mainChat(store);
  expect(rowsOf(store, selection(message("missing")))).toEqual([]);
  feed(store, [event("t1", "msg.user", { text: "from a peer", clientId: "c7", from: { peer: "t9" } }, "peer1")]);
  expect(rowsOf(store, selection(message("peer1")))).toEqual([]);
});
