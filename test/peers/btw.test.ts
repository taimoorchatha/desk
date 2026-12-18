// A side question isn't a chat to other chats (docs/spec/branches.md,
// "/btw"): list_chats never shows one, and no message or card reaches one.
import { expect, test } from "bun:test";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createPeerSeam } from "../../src/peers/seam.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, eventsOfTypes } from "../../src/store/events.ts";
import type { AppendInput } from "../../src/types.ts";

const clock = createClock();
const readMessage = { name: "read_message", description: "read", input_schema: { type: "object" as const } };

test("list_chats never shows a side question, and nothing can message one", () => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const created = (workspace: string) => ({ title: "T", model: "m", effort: "medium", system: "s", workspace, tools: [readMessage] });
  const add = (input: AppendInput) => appendEvent(db, "node-a", clock, input);
  add({ thread: "a", type: "thread.created", data: created("/w") });
  add({ thread: "b", type: "thread.created", data: created("/w") });
  const branch = { chat: "b", from: "b", after: null, through: "x", how: "btw" };
  add({ thread: "near", type: "thread.created", data: { ...created("/w"), kind: "btw", branch } });
  add({ thread: "far", type: "thread.created", data: { ...created("/elsewhere"), kind: "btw", branch } });

  const append = (...inputs: AppendInput[]) => inputs.forEach(add);
  const peers = createPeerSeam({ db, append, pending: () => {}, limits: () => DEFAULT_LIMITS.peers });
  const fromA = peers.forExecution({ thread: "a", origin: "exec-a", originThread: "a", hops: 0 });
  expect(fromA.listChats().map((chat) => chat.id)).toEqual(["b"]);
  expect(fromA.listChats(true).map((chat) => chat.id)).toEqual(["b"]);
  for (const target of ["near", "far"]) {
    expect(fromA.pairsToApprove(target)).toEqual([]);
    expect(fromA.deliverPeer({ target, kind: "send", text: "hi", call: "c1", approved: true })).toBe(`There is no chat ${target}.`);
  }
  expect(eventsOfTypes(db, ["peer.pending"])).toEqual([]);
});

// UAT run TE (G233): a branch is a chat, so list_chats names it with its chat.
test("list_chats names a branch with the chat it belongs to", () => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const created = (title: string) => ({ title, model: "m", effort: "medium", system: "s", workspace: "/w", tools: [readMessage] });
  const add = (input: AppendInput) => appendEvent(db, "node-a", clock, input);
  add({ thread: "a", type: "thread.created", data: created("A") });
  add({ thread: "b", type: "thread.created", data: created("Cats") });
  const branch = { chat: "b", from: "b", after: null, through: "x", how: "after" };
  add({ thread: "c", type: "thread.created", data: { ...created("New thread"), branch } });
  add({ thread: "c", type: "thread.renamed", data: { title: "Dog names", auto: true } });
  const append = (...inputs: AppendInput[]) => inputs.forEach(add);
  const peers = createPeerSeam({ db, append, pending: () => {}, limits: () => DEFAULT_LIMITS.peers });
  const fromA = peers.forExecution({ thread: "a", origin: "exec-a", originThread: "a", hops: 0 });
  expect(fromA.listChats().map((chat) => chat.title)).toEqual(["Cats", "Cats › Dog names"]);
});

// Review of TE-6: the root's title is the root's to show, and a long one
// must not hide the branch's own name.
function branchFixture(rootTitle: string, rootWorkspace: string) {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const created = (title: string, workspace: string) => ({ title, model: "m", effort: "medium", system: "s", workspace, tools: [readMessage] });
  const add = (input: AppendInput) => appendEvent(db, "node-a", clock, input);
  add({ thread: "a", type: "thread.created", data: created("A", "/ws-a") });
  add({ thread: "root", type: "thread.created", data: created(rootTitle, "/ws-a") });
  const branch = { chat: "root", from: "root", after: null, through: "x", how: "after" };
  add({ thread: "one", type: "thread.created", data: { ...created("Draft one", "/ws-a"), branch } });
  add({ thread: "two", type: "thread.created", data: { ...created("Draft two", "/ws-a"), branch } });
  if (rootWorkspace !== "/ws-a") add({ thread: "root", type: "thread.workspace_changed", data: { workspace: rootWorkspace } });
  const append = (...inputs: AppendInput[]) => inputs.forEach(add);
  const peers = createPeerSeam({ db, append, pending: () => {}, limits: () => DEFAULT_LIMITS.peers });
  const from = (thread: string) => peers.forExecution({ thread, origin: `exec-${thread}`, originThread: thread, hops: 0 });
  return { db, fromA: from("a"), from };
}

test("list_chats shows a branch's chat only where the chat itself shows", () => {
  const { db, fromA, from } = branchFixture("Acquisition of Acme, private", "/ws-b");
  expect(fromA.listChats().map((chat) => chat.title)).toEqual(["Draft one", "Draft two"]);
  expect(fromA.listChats(true).map((chat) => chat.title)).toEqual(["Acquisition of Acme, private", "Acquisition of Acme, private › Draft one", "Acquisition of Acme, private › Draft two"]);
  // The title a message carries is the sender's own, never the root's.
  from("one").deliverPeer({ target: "a", kind: "send", text: "hi", call: "c1" });
  const [pending] = eventsOfTypes(db, ["peer.pending"], "a").map((event) => event.data as { sender: { title: string } });
  expect(pending!.sender.title).toBe("Draft one");
});

test("a long chat title is cut apart from the branch's name, which survives", () => {
  const long = "Please refactor the payment module so that every retry uses exponential backoff and jitter";
  const { fromA } = branchFixture(long, "/ws-a");
  const titles = fromA.listChats().map((chat) => chat.title);
  expect(titles).toContain("Please refactor the payment module so th… › Draft one");
  expect(titles).toContain("Please refactor the payment module so th… › Draft two");
});
