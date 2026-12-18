// What one move writes, in order: the move, kept rules, YOLO off, released
// claims, withdrawn messages with their "not read" answers, and the note.
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations } from "../../src/store/events.ts";
import type { AppendInput, PeerPending } from "../../src/types.ts";
import { MOVED_NOTE, moveWrites } from "../../src/workspace/change.ts";

const clock = createClock();
let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  for (const thread of ["a", "b"]) append(thread, "thread.created", { title: `Chat "${thread}"`, model: "m", effort: "medium", system: "s", workspace: "/w1" });
});

function append(thread: string, type: string, data: unknown) {
  return appendEvent(db, "node-a", clock, { thread, type, data });
}
function store(writes: AppendInput[]) {
  for (const write of writes) appendEvent(db, "node-a", clock, write);
}
const rule = (match: string) => ({ tool: "run_command", match, effect: "allow" as const });
const claim = (thread: string, path: string, workspace = "/w1") => append(thread, "file.claimed", { path, thread, workspace });
function waiting(message: string, kind: "send" | "ask", extra: Partial<PeerPending> = {}) {
  const sender = { title: "B", workspace: "/w1", provider: "anthropic", trusted: false };
  const data: PeerPending = { message, kind, from: { thread: "b", call: "c1" }, sender, text: "hi", origin: "x0", originThread: "b", hops: 1, ...extra };
  append("a", "peer.pending", data);
}
const typesOf = (writes: AppendInput[]) => writes.map((write) => `${write.thread} ${write.type}`);

test("the owner's move of a quiet chat writes the move and the exact note", () => {
  const { writes, askers } = moveWrites(db, "a", "/w2", { by: "owner" });
  const note = "The owner moved this chat to another workspace folder. From here on, files and commands are in the new folder; paths and file contents from earlier in this conversation refer to the old one. Re-read files before editing them.";
  expect(MOVED_NOTE).toBe(note);
  expect(writes).toEqual([
    { thread: "a", type: "thread.workspace_changed", data: { workspace: "/w2", previous: "/w1", by: "owner" } },
    { thread: "a", type: "msg.system", data: { text: note } },
  ]);
  expect(askers).toEqual([]);
});

test("the model's move names its call, and writes no note and keeps no rules", () => {
  append("a", "perm.rule", { rule: rule("network") });
  const { writes } = moveWrites(db, "a", "/w2", { by: "model", callId: "call-1", keepRules: true });
  expect(writes).toEqual([{ thread: "a", type: "thread.workspace_changed", data: { workspace: "/w2", previous: "/w1", by: "model", callId: "call-1" } }]);
});

test("kept rules are exactly those given since the last move, copied in order after it", () => {
  append("a", "perm.rule", { rule: rule("old folder only") });
  store(moveWrites(db, "a", "/w2", { by: "owner" }).writes);
  append("a", "perm.rule", { rule: rule("network") });
  append("a", "perm.rule", { rule: rule("git status") });

  const dropped = moveWrites(db, "a", "/w3", { by: "owner" }).writes;
  expect(typesOf(dropped)).toEqual(["a thread.workspace_changed", "a msg.system"]);
  const kept = moveWrites(db, "a", "/w3", { by: "owner", keepRules: true }).writes;
  expect(kept[0]!.data).toMatchObject({ workspace: "/w3", previous: "/w2" });
  expect(kept.slice(1, -1)).toEqual([
    { thread: "a", type: "perm.rule", data: { rule: rule("network") } },
    { thread: "a", type: "perm.rule", data: { rule: rule("git status") } },
  ]);
});

test("a branch keeps the rules it inherited as well as its own, as its asks apply both", () => {
  append("a", "perm.rule", { rule: rule("network") });
  const message = append("a", "msg.user", { text: "hi", clientId: "u1" });
  // "c" forked "a" after that message, so the rule is in its view.
  const branch = { chat: "a", from: "a", after: message.id, through: message.id, how: "after" };
  append("c", "thread.created", { title: "C", model: "m", effort: "medium", system: "s", workspace: "/w1", branch });
  append("c", "perm.rule", { rule: rule("git status") });
  const { writes } = moveWrites(db, "c", "/w2", { by: "owner", keepRules: true });
  expect(writes.filter((write) => write.type === "perm.rule")).toEqual([
    { thread: "c", type: "perm.rule", data: { rule: rule("network") } },
    { thread: "c", type: "perm.rule", data: { rule: rule("git status") } },
  ]);
});

test("a move turns YOLO off, and says nothing about a chat that wasn't in it", () => {
  append("a", "perm.mode_changed", { mode: "yolo_network", by: "owner", capTokens: 1000 });
  const { writes } = moveWrites(db, "a", "/w2", { by: "model", callId: "c" });
  expect(writes[1]).toEqual({ thread: "a", type: "perm.mode_changed", data: { mode: "default", by: "moved" } });
  store(writes);
  expect(typesOf(moveWrites(db, "a", "/w3", { by: "model", callId: "c" }).writes)).toEqual(["a thread.workspace_changed"]);
});

test("this chat's claims in the old folder are released, lapsed or not, and no one else's", () => {
  claim("a", "mine.ts");
  claim("a", "lapsed.ts");
  append("a", "execution.ended", { executionId: "e1", outcome: "done" });
  claim("a", "given-up.ts");
  append("a", "file.released", { path: "given-up.ts", thread: "a", workspace: "/w1" });
  claim("a", "elsewhere.ts", "/other");
  claim("b", "theirs.ts");
  // B took this file over after A's claim lapsed.
  claim("a", "taken.ts");
  claim("b", "taken.ts");

  const { writes } = moveWrites(db, "a", "/w2", { by: "owner" });
  const released = writes.filter((write) => write.type === "file.released");
  expect(released).toEqual([
    { thread: "a", type: "file.released", data: { path: "mine.ts", thread: "a", workspace: "/w1" } },
    { thread: "a", type: "file.released", data: { path: "lapsed.ts", thread: "a", workspace: "/w1" } },
  ]);
});

test("waiting messages are withdrawn, and a waiting question is answered as not read into its asker", () => {
  waiting("m-read", "send");
  append("a", "msg.user", { text: "[desk] …", clientId: "peer-m-read", from: { peer: "m-read" } });
  waiting("m-send", "send");
  waiting("m-ask", "ask", { origin: "x9", hops: 2, originWorkspace: "/w0" });
  append("a", "thread.renamed", { title: "Moved\nchat" });

  const { writes, askers } = moveWrites(db, "a", "/w2", { by: "owner" });
  expect(typesOf(writes)).toEqual(["a thread.workspace_changed", "a peer.withdrawn", "a peer.withdrawn", "b peer.pending", "a msg.system"]);
  const reason = "this chat moved to another workspace before reading it";
  expect(writes[1]!.data).toEqual({ message: "m-send", reason });
  expect(writes[2]!.data).toEqual({ message: "m-ask", reason });
  expect(writes[3]!.data).toEqual({
    message: expect.any(String),
    kind: "answer",
    from: { thread: "a" },
    inReplyTo: "m-ask",
    sender: { title: "Moved chat", workspace: "/w2", provider: "anthropic", trusted: false },
    text: 'Answer from chat "Moved chat" (a): not read. The chat moved to another workspace before reading this question, so it went unanswered. Ask again if it still matters.',
    origin: "x9",
    originThread: "b",
    hops: 2,
    originWorkspace: "/w0",
  });
  expect(askers).toEqual(["b"]);
});

test("a question answered as not read says which provider the moved chat runs on", () => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  append("a", "thread.created", { title: "A", model: "m", effort: "medium", system: "s", workspace: "/w1", provider: "ollama" });
  append("b", "thread.created", { title: "B", model: "m", effort: "medium", system: "s", workspace: "/w1" });
  waiting("m-ask", "ask");

  const { writes } = moveWrites(db, "a", "/w2", { by: "owner" });
  const answer = writes.find((write) => write.type === "peer.pending")!.data as PeerPending;
  expect(answer.sender.provider).toBe("ollama");
});
