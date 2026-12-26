// The fork route on a chat that runs on an agent (#117, docs/spec/acp.md,
// "Branches open a session of their own"): what each branch's transcript
// carries, its tool steps and checkpoint, and its files note and rewind.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as view from "../../src/branches/view.ts";
import { snapshot } from "../../src/checkpoints/git.ts";
import { config } from "../../src/config.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";
import { startDesk } from "./server.ts";

// Checkpoint git looks at HOME.
const saved = { home: process.env.HOME, deskHome: config.home };
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-branch-home-")));
  config.home = join(process.env.HOME, ".desk");
});
afterAll(() => {
  process.env.HOME = saved.home;
  config.home = saved.deskHome;
});

let desk: ReturnType<typeof startDesk>;
// A model chat, whose folder the Kiro chats below work in.
let root: string;

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const add = (thread: string, type: string, data: unknown, parent?: string) => appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type, data, parent });
const ofType = (thread: string, type: string) => threadEvents(desk.db, thread).filter((event) => event.type === type);
const createdOf = (thread: string) => ofType(thread, "thread.created")[0]!.data as EventData["thread.created"];
async function fork(from: string, body: object): Promise<{ status: number; json?: any; text?: string }> {
  const res = await desk.api(`/api/threads/${from}/branch`, { clientId: crypto.randomUUID(), ...body });
  return res.ok ? { status: res.status, json: await res.json() } : { status: res.status, text: await res.text() };
}

beforeEach(async () => {
  desk = startDesk();
  root = ((await (await desk.api("/api/threads", {})).json()) as { id: string }).id;
});
afterEach(() => desk.stop());

// A Kiro chat of three turns: what each branch's transcript note carries.
function kiroChat() {
  add("on-kiro", "thread.created", { ...createdOf(root), title: "Kiro chat", model: "kiro", provider: "kiro", system: "", tools: [] });
  const turns = ["one", "two", "three"].map((text, n) => {
    const asked = add("on-kiro", "msg.user", { text, clientId: `k${n}` });
    add("on-kiro", "execution.started", { executionId: `k${n}` });
    const content = [{ type: "text", text: text.toUpperCase() }];
    const answer = add("on-kiro", "msg.assistant", { executionId: `k${n}`, provider: "kiro", model: "kiro", content, stopReason: "end_turn", usage }, asked.id);
    add("on-kiro", "execution.ended", { executionId: `k${n}`, outcome: "done" });
    return { asked, answer };
  });
  return turns;
}
const notesOf = (thread: string) => ofType(thread, "msg.system").map((event) => event.data as EventData["msg.system"]);

test("editing a Kiro chat's third message carries only the first two turns, for the branch's new session", async () => {
  const turns = kiroChat();
  const edit = await fork("on-kiro", { at: turns[2]!.asked.id, how: "edit" });
  expect(edit.status).toBe(200);
  expect(edit.json.draft).toBe("three");
  expect(desk.started).toEqual([]);
  const [note, ...others] = notesOf(edit.json.thread);
  expect(others).toEqual([]);
  expect(note!.carried).toEqual({ thread: "on-kiro", through: turns[1]!.answer.id });
  expect(note!.text).toStartWith('The message above continues chat "Kiro chat" (id on-kiro) in a new branch');
  expect(note!.text).toContain("[owner]\n  one\n\n[assistant · kiro]\n  ONE\n\n[owner]\n  two\n\n[assistant · kiro]\n  TWO");
  expect(note!.text).not.toContain("[owner]\n  three");
  expect(note!.text).not.toContain("THREE");
});

test("retrying a Kiro chat's second message carries the first turn and starts the reply; the message goes as itself", async () => {
  const turns = kiroChat();
  const retry = await fork("on-kiro", { at: turns[1]!.asked.id, how: "after" });
  expect(desk.started).toEqual([retry.json.thread]);
  const [note] = notesOf(retry.json.thread);
  expect(note!.carried).toEqual({ thread: "on-kiro", through: turns[0]!.answer.id });
  expect(note!.text).toContain("ONE");
  expect(note!.text).not.toContain("[owner]\n  two");
  // Retrying the first message carries nothing: nothing came before it.
  const first = await fork("on-kiro", { at: turns[0]!.asked.id, how: "after" });
  expect(notesOf(first.json.thread)).toEqual([]);
});

test("a branch of a chat on a named agent opens its session on that agent too (#142)", async () => {
  add("named", "thread.created", { ...createdOf(root), title: "Kiro chat", model: "kiro", provider: "kiro", system: "", tools: [], namedAgent: "Demo Reviewer" });
  const asked = add("named", "msg.user", { text: "one", clientId: "n0" });
  const retry = await fork("named", { at: asked.id, how: "after" });
  expect(createdOf(retry.json.thread)).toMatchObject({ provider: "kiro", namedAgent: "Demo Reviewer" });
  const turns = kiroChat();
  const plain = await fork("on-kiro", { at: turns[0]!.asked.id, how: "after" });
  expect(createdOf(plain.json.thread).namedAgent).toBeUndefined();
});

// A Kiro turn as src/agents/turn.ts writes it: the turn's checkpoint, a text
// run, the agent's edit of a.txt (a tool call in no reply's content), the
// text run after it. Then the owner's next message.
async function kiroEditTurn() {
  const ws = createdOf(root).workspace!;
  add("on-kiro", "thread.created", { ...createdOf(root), title: "Kiro chat", model: "kiro", provider: "kiro", system: "", tools: [] });
  writeFileSync(join(ws, "a.txt"), "before\n");
  const asked = add("on-kiro", "msg.user", { text: "write a.txt", clientId: "k1" });
  add("on-kiro", "execution.started", { executionId: "x1" });
  const checkpoint = add("on-kiro", "checkpoint.created", { executionId: "x1", step: 1, commit: await snapshot(ws, { storeRoot: desk.storeRoot }), workspace: ws });
  const kiroReply = (text: string, parent: string) => add("on-kiro", "msg.assistant", { executionId: "x1", provider: "kiro", model: "kiro", content: [{ type: "text", text }], stopReason: null, usage }, parent);
  const before = kiroReply("Writing it.", asked.id);
  add("on-kiro", "tool.started", { executionId: "x1", callId: "x1:t1", name: "kiro:edit", title: "Write a.txt", kind: "edit", input: { path: "a.txt" } });
  writeFileSync(join(ws, "a.txt"), "after\n");
  add("on-kiro", "tool.ended", { executionId: "x1", callId: "x1:t1", status: "completed", output: "wrote 1 line", ms: 0 });
  const done = kiroReply("Done.", before.id);
  add("on-kiro", "execution.ended", { executionId: "x1", outcome: "done" });
  const next = add("on-kiro", "msg.user", { text: "now run it", clientId: "k2" });
  return { ws, checkpoint, before, done, next };
}

test("a branch of a Kiro chat keeps the agent's tool steps and its turn's checkpoint, and can rewind to it", async () => {
  const { ws, checkpoint, next } = await kiroEditTurn();
  const edit = await fork("on-kiro", { at: next.id, how: "edit" });
  const branch = edit.json.thread;
  const types = view.branchView((thread) => threadEvents(desk.db, thread), branch).map((event) => event.type);
  expect(types).toEqual(expect.arrayContaining(["tool.started", "tool.ended", "checkpoint.created"]));
  const [note] = notesOf(branch);
  expect(note!.text).toContain("[assistant · kiro]\n  Writing it.\n\n[tool call kiro:edit · x1:t1] Write a.txt\n\n[tool result x1:t1 · completed]\n  wrote 1 line\n\n[assistant · kiro]\n  Done.");

  const changes = await desk.api(`/api/threads/${branch}/checkpoints/${checkpoint.id}/changes`);
  expect(changes.status).toBe(200);
  expect((await changes.json()).files).toEqual(["a.txt"]);
  expect((await desk.api(`/api/threads/${branch}/rewind`, { checkpointEventId: checkpoint.id, files: ["a.txt"] })).status).toBe(200);
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("before\n");
});

test("Branch from here on a Kiro text run before its turn's edit: told files changed, and the rewind goes to the turn's start", async () => {
  const { ws, before } = await kiroEditTurn();
  const kept = await fork("on-kiro", { at: before.id, how: "after" });
  expect(notesOf(kept.json.thread).map((note) => note.carried !== undefined)).toEqual([true, false]);
  expect(notesOf(kept.json.thread)[1]!.text).toStartWith("This conversation was branched");

  const rewound = await fork("on-kiro", { at: before.id, how: "after", files: "rewind", checkpointFiles: ["a.txt"] });
  expect(rewound.status).toBe(200);
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("before\n");
});

test("Branch from here on a Kiro text run after one of its turn's calls can't rewind, since no snapshot holds that point", async () => {
  const { ws, done } = await kiroEditTurn();
  // The turn answering "now run it": a call, a text run, then another call.
  add("on-kiro", "execution.started", { executionId: "x2" });
  add("on-kiro", "checkpoint.created", { executionId: "x2", step: 1, commit: await snapshot(ws, { storeRoot: desk.storeRoot }), workspace: ws });
  add("on-kiro", "tool.started", { executionId: "x2", callId: "x2:t1", name: "kiro:execute", title: "bun test", kind: "execute", input: {} });
  add("on-kiro", "tool.ended", { executionId: "x2", callId: "x2:t1", status: "completed", output: "1 pass", ms: 0 });
  const mid = add("on-kiro", "msg.assistant", { executionId: "x2", provider: "kiro", model: "kiro", content: [{ type: "text", text: "Passes. Tidying." }], stopReason: null, usage }, done.id);
  add("on-kiro", "tool.started", { executionId: "x2", callId: "x2:t2", name: "kiro:edit", title: "Edit a.txt", kind: "edit", input: {} });
  add("on-kiro", "tool.ended", { executionId: "x2", callId: "x2:t2", status: "completed", output: "ok", ms: 0 });
  add("on-kiro", "execution.ended", { executionId: "x2", outcome: "done" });

  const rewind = await fork("on-kiro", { at: mid.id, how: "after", files: "rewind", checkpointFiles: [] });
  expect(rewind.status).toBe(400);
  expect(rewind.text).toStartWith("The agent ran tools earlier in this turn");
  const kept = await fork("on-kiro", { at: mid.id, how: "after" });
  expect(notesOf(kept.json.thread)[1]!.text).toStartWith("This conversation was branched");
});

test("a Kiro branch from a later checkpoint is told files may have changed, after its transcript", async () => {
  const turns = kiroChat();
  add("on-kiro", "checkpoint.created", { executionId: "k2", step: 1, commit: "c", workspace: createdOf(root).workspace });
  const edit = await fork("on-kiro", { at: turns[1]!.asked.id, how: "edit" });
  expect(notesOf(edit.json.thread).map((note) => note.carried !== undefined)).toEqual([true, false]);
});

test("redacting a message in a Kiro chat blanks the transcript a branch carries of it", async () => {
  const turns = kiroChat();
  const edit = await fork("on-kiro", { at: turns[2]!.asked.id, how: "edit" });
  expect(notesOf(edit.json.thread)[0]!.text).toContain("ONE");
  const res = await desk.api("/api/threads/on-kiro/redact", { eventId: turns[0]!.answer.id, reason: "leaked key" });
  expect(res.status).toBe(200);
  const blanked = ofType(edit.json.thread, "event.redacted").map((event) => (event.data as { target: string }).target);
  expect(blanked).toEqual([ofType(edit.json.thread, "msg.system")[0]!.id]);
});

test("redacting a Kiro chat's turn after the fork point leaves the branch's transcript, and a running branch doesn't hold it up", async () => {
  const turns = kiroChat();
  // Edit the third message: the branch carries turns 1 and 2 only.
  const branch = (await fork("on-kiro", { at: turns[2]!.asked.id, how: "edit" })).json.thread;
  desk.running.add(branch);
  const res = await desk.api("/api/threads/on-kiro/redact", { eventId: turns[2]!.answer.id, reason: "leaked key" });
  expect(res.status).toBe(200);
  expect(ofType(branch, "event.redacted")).toEqual([]);
  expect(notesOf(branch)[0]!.text).toContain("TWO");
});

test("a workflow's agent can't be branched, on a model or on Kiro: the chat it works for can", async () => {
  const words = 'This thread works for "New thread". Branch the chat it works for.';
  for (const provider of [{}, { model: "kiro", provider: "kiro" }]) {
    const agent = `wf-${crypto.randomUUID()}`;
    add(agent, "thread.created", { ...createdOf(root), ...provider, parent: { thread: root, by: "workflow", depth: 1 } });
    const asked = add(agent, "msg.user", { text: "review the diff", clientId: "w1" });
    expect(await fork(agent, { at: asked.id, how: "edit" })).toEqual({ status: 409, text: words });
    expect(await fork(agent, { at: asked.id, how: "after" })).toEqual({ status: 409, text: words });
  }
  const made = desk.db.query("SELECT count(*) AS n FROM events WHERE type = 'thread.created' AND json_extract(raw, '$.data.branch') IS NOT NULL").get() as { n: number };
  expect(made.n).toBe(0);
});

test("a chat on an agent takes no side question or subtask, and nothing is written", async () => {
  kiroChat();
  const words = "This chat runs on Kiro, which keeps its own history, so it can't take a side question or subtask.";
  for (const how of ["btw", "subtask"]) {
    const res = await desk.api(`/api/threads/on-kiro/${how}`, { text: "a side question", clientId: crypto.randomUUID() });
    expect([res.status, await res.text()]).toEqual([409, words]);
  }
  const made = desk.db.query("SELECT count(*) AS n FROM events WHERE type = 'thread.created'").get() as { n: number };
  expect(made.n).toBe(2);
});
