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
