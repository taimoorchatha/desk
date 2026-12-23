// The fork route (docs/spec/branches.md, "The routes"): each status, what
// each kind of fork writes, and that a retried POST makes one branch.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as view from "../../src/branches/view.ts";
import { snapshot } from "../../src/checkpoints/git.ts";
import { createdEvent } from "../../src/import/events.ts";
import { config } from "../../src/config.ts";
import { sharedBy } from "../../src/http/branches.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";
import type { EventData, StoredEvent } from "../../src/types.ts";
import { startDesk } from "./server.ts";

// Checkpoint git looks at HOME, and the depth limit is read from desk's home.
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
let root: string;
let first: StoredEvent;
let reply: StoredEvent;
let second: StoredEvent;

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const add = (thread: string, type: string, data: unknown, parent?: string) => appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type, data, parent });
const ofType = (thread: string, type: string) => threadEvents(desk.db, thread).filter((event) => event.type === type);
const createdOf = (thread: string) => ofType(thread, "thread.created")[0]!.data as EventData["thread.created"];
async function fork(from: string, body: object): Promise<{ status: number; json?: any; text?: string }> {
  const res = await desk.api(`/api/threads/${from}/branch`, { clientId: crypto.randomUUID(), ...body });
  return res.ok ? { status: res.status, json: await res.json() } : { status: res.status, text: await res.text() };
}

// The root: your message, a reply, then your second message waiting for one.
beforeEach(async () => {
  desk = startDesk();
  root = ((await (await desk.api("/api/threads", {})).json()) as { id: string }).id;
  first = add(root, "msg.user", { text: "first", clientId: "u1" });
  add(root, "execution.started", { executionId: "e1" });
  const content = [{ type: "text", text: "one", citations: null }];
  reply = add(root, "msg.assistant", { executionId: "e1", model: "fake", content, stopReason: "end_turn", usage }, first.id);
  add(root, "execution.ended", { executionId: "e1", outcome: "done" });
  second = add(root, "msg.user", { text: "second", clientId: "u2" });
});
afterEach(() => desk.stop());

test("each refusal has its status", async () => {
  expect((await fork("nope", { at: reply.id, how: "after" })).status).toBe(404);
  expect((await fork(root, { at: "nope", how: "after" })).status).toBe(404);
  expect((await fork(root, { at: reply.id, how: "sideways" })).status).toBe(400);
  expect(await fork(root, { at: reply.id, how: "edit" })).toEqual({ status: 400, text: "Only your own messages can be edited in a new branch." });

  const btw = add("side", "thread.created", { ...createdOf(root), kind: "btw", branch: { chat: root, from: root, after: reply.id, through: reply.id, how: "btw" } });
  expect((await fork("side", { at: reply.id, how: "after" })).status).toBe(409);
  expect(btw.thread).toBe("side");

  // Sixteen forks deep is the most; a seventeenth is refused.
  let from = root;
  for (let depth = 1; depth <= 16; depth++) {
    const made = await fork(from, { at: reply.id, how: "after" });
    expect(made.status).toBe(200);
    from = made.json.thread;
  }
  expect(await fork(from, { at: reply.id, how: "after" })).toEqual({ status: 409, text: "This branch is 16 forks deep. Branch from an earlier branch instead." });
});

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

test("Branch from here starts nothing, Retry starts the reply, Edit returns your text", async () => {
  const fromHere = await fork(root, { at: reply.id, how: "after", clientId: "c1" });
  const created = createdOf(fromHere.json.thread);
  const { model, effort, system, tools, workspace } = createdOf(root);
  expect(created).toEqual({ title: "New thread", model, effort, system, tools, workspace, branch: { chat: root, from: root, after: reply.id, through: reply.id, how: "after", clientId: "c1" } });
  expect(fromHere.json).toEqual({ thread: fromHere.json.thread });
  expect(desk.started).toEqual([]);

  const retry = await fork(root, { at: first.id, how: "after" });
  expect(createdOf(retry.json.thread).branch).toMatchObject({ after: first.id, through: first.id });
  expect(desk.started).toEqual([retry.json.thread]);

  const edit = await fork(root, { at: second.id, how: "edit" });
  expect(edit.json.draft).toBe("second");
  expect(createdOf(edit.json.thread).branch).toMatchObject({ after: reply.id, through: second.id, how: "edit" });
  expect(desk.started).toEqual([retry.json.thread]);
  // None of them says the files may have changed: no later step took a checkpoint.
  for (const branch of [fromHere, retry, edit]) expect(ofType(branch.json.thread, "msg.system")).toEqual([]);
});

test("a request id finds the branch it made, but never a branch of another kind", async () => {
  const edit = await fork(root, { at: second.id, how: "edit", clientId: "same" });
  expect((await fork(root, { at: second.id, how: "edit", clientId: "same" })).json.thread).toBe(edit.json.thread);
  expect(await fork(root, { at: second.id, how: "after", clientId: "same" })).toEqual({ status: 409, text: "That request id already made a different kind of branch." });
  expect(desk.started).toEqual([]);
});

test("a branch from before a later step's checkpoint is told files may have changed", async () => {
  add(root, "execution.started", { executionId: "e2" });
  add(root, "checkpoint.created", { executionId: "e2", step: 1, commit: "c", workspace: createdOf(root).workspace });
  add(root, "execution.ended", { executionId: "e2", outcome: "done" });
  const third = add(root, "msg.user", { text: "third", clientId: "u3" });
  const early = await fork(root, { at: reply.id, how: "after" });
  expect(ofType(early.json.thread, "msg.system").map((event) => event.data)).toEqual([
    { text: "This conversation was branched from an earlier point. Files in the workspace may have changed since then; re-read files before editing them." },
  ]);
  const late = await fork(root, { at: third.id, how: "after" });
  expect(ofType(late.json.thread, "msg.system")).toEqual([]);
});

test("a retried POST returns the branch the first one made", async () => {
  const once = await fork(root, { at: second.id, how: "edit", clientId: "same" });
  const again = await fork(root, { at: second.id, how: "edit", clientId: "same" });
  expect(again).toEqual(once);
  expect(again.json.draft).toBe("second");
  const branches = (await (await desk.api("/api/threads")).json()) as { id: string; chat?: string }[];
  expect(branches.filter((thread) => thread.chat === root)).toHaveLength(1);
});

test("a branch starts in its parent's folder at the fork point, with the model current there", async () => {
  const { workspace, model } = createdOf(root);
  const moved = realpathSync(mkdtempSync(join(tmpdir(), "desk-branch-moved-")));
  add(root, "thread.model_changed", { model: "other" });
  add(root, "thread.workspace_changed", { workspace: moved, previous: workspace, by: "owner" });
  const third = add(root, "msg.user", { text: "third", clientId: "u3" });
  const late = await fork(root, { at: third.id, how: "after" });
  const early = await fork(root, { at: reply.id, how: "after" });
  expect([createdOf(late.json.thread).workspace, createdOf(early.json.thread).workspace]).toEqual([moved, workspace]);

  // The model change came before `third`, so the later branch inherited it.
  expect((await desk.api(`/api/threads/${late.json.thread}/settings`, { model })).status).toBe(200);
  expect(ofType(late.json.thread, "thread.model_changed").map((event) => event.data)).toEqual([{ model }]);
});

// A later step, answering `second`, changed a.txt in `ws` after its checkpoint.
async function laterStepChangedAFile(ws = createdOf(root).workspace!) {
  writeFileSync(join(ws, "a.txt"), "before\n");
  const commit = await snapshot(ws, { storeRoot: desk.storeRoot });
  add(root, "execution.started", { executionId: "e2" });
  const content = [{ type: "tool_use", id: "w1", name: "write_file", input: {} }];
  add(root, "msg.assistant", { executionId: "e2", model: "fake", content, stopReason: "tool_use", usage }, second.id);
  const checkpoint = add(root, "checkpoint.created", { executionId: "e2", step: 1, commit, workspace: ws });
  writeFileSync(join(ws, "a.txt"), "after\n");
  add(root, "tool.ended", { executionId: "e2", callId: "w1", status: "completed", output: "wrote", ms: 1 });
  add(root, "execution.ended", { executionId: "e2", outcome: "done" });
  return { ws, checkpoint };
}

test("rewinding files for a branch restores them in the parent, which is told", async () => {
  const { ws, checkpoint } = await laterStepChangedAFile();
  const rewind = { at: reply.id, how: "after", files: "rewind" };
  expect(await fork(root, { ...rewind, checkpointFiles: [] })).toEqual({ status: 412, text: JSON.stringify({ files: ["a.txt"] }) });

  const made = await fork(root, { ...rewind, checkpointFiles: ["a.txt"] });
  expect(made.status).toBe(200);
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("before\n");
  const restored = { checkpointEventId: checkpoint.id, files: ["a.txt"], commitBefore: expect.any(String), workspace: ws, forBranch: made.json.thread };
  expect(ofType(root, "checkpoint.restored").map((event) => event.data)).toEqual([restored]);
  const note = "The owner rewound workspace files to an earlier point of this conversation to start another branch from there; 1 file was restored. Re-read files before editing them.";
  expect(ofType(root, "msg.system").map((event) => event.data)).toEqual([{ text: note }]);
  // Its history and the files agree now, so the branch has no note.
  expect(ofType(made.json.thread, "msg.system")).toEqual([]);
});

// A1-10: the fork answers 409 and makes no branch, so the parent's record can't name one.
test.skipIf(process.getuid?.() === 0)("a fork whose rewind stops part-way records it without naming a branch", async () => {
  const ws = createdOf(root).workspace!;
  mkdirSync(join(ws, "sub"));
  writeFileSync(join(ws, "sub", "f.txt"), "before\n");
  await laterStepChangedAFile();
  writeFileSync(join(ws, "sub", "f.txt"), "after\n");
  chmodSync(join(ws, "sub"), 0o555);
  try {
    const made = await fork(root, { at: reply.id, how: "after", files: "rewind", checkpointFiles: ["a.txt", "sub/f.txt"] });
    expect(made.status).toBe(409);
  } finally {
    chmodSync(join(ws, "sub"), 0o755);
  }
  const [restored] = ofType(root, "checkpoint.restored");
  expect(restored!.data).toMatchObject({ files: ["a.txt"], leftInPlace: ["sub/f.txt"] });
  expect(restored!.data).not.toHaveProperty("forBranch");
});

test("a fork looks only at its own folder's files, not those of a folder the parent moved to later", async () => {
  const before = createdOf(root).workspace!;
  const moved = realpathSync(mkdtempSync(join(tmpdir(), "desk-branch-moved-")));
  add(root, "thread.workspace_changed", { workspace: moved, previous: before, by: "owner" });
  await laterStepChangedAFile(moved);
  const rewind = { at: reply.id, how: "after", files: "rewind", checkpointFiles: ["a.txt"] };
  expect(await fork(root, rewind)).toEqual({ status: 400, text: "No step after this point changed files, so there is nothing to rewind." });
  expect(readFileSync(join(moved, "a.txt"), "utf8")).toBe("after\n");
  expect(ofType(root, "checkpoint.restored")).toEqual([]);
  // Nothing changed in the folder the branch works in, so it isn't told files may have.
  const branch = (await fork(root, { at: reply.id, how: "after" })).json.thread;
  expect(createdOf(branch).workspace).toBe(before);
  expect(ofType(branch, "msg.system")).toEqual([]);
});

test("a rewind for a branch waits for every thread of the chat in that folder", async () => {
  const { ws } = await laterStepChangedAFile();
  const sibling = (await fork(root, { at: reply.id, how: "after" })).json.thread;
  add("side", "thread.created", { ...createdOf(root), kind: "btw", branch: { chat: root, from: root, after: reply.id, through: reply.id, how: "btw" } });
  const rewind = { at: reply.id, how: "after", files: "rewind", checkpointFiles: ["a.txt"] };

  desk.running.add(sibling);
  expect(await fork(root, rewind)).toEqual({ status: 409, text: `Stop the replies in this chat's branches that work in ${ws} first.` });
  desk.running.delete(sibling);
  desk.running.add(root);
  expect(await fork(root, rewind)).toEqual({ status: 409, text: "Stop the reply before rewinding" });
  desk.running.delete(root);
  // A side question changes no files, so it doesn't count.
  desk.running.add("side");
  expect((await fork(root, rewind)).status).toBe(200);
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("before\n");
});

test("a branch rewinds to a checkpoint it inherited, and the confirm names who else works there", async () => {
  const { ws, checkpoint } = await laterStepChangedAFile();
  const third = add(root, "msg.user", { text: "third", clientId: "u3" });
  const branch = (await fork(root, { at: third.id, how: "after" })).json.thread;
  const changes = await (await desk.api(`/api/threads/${branch}/checkpoints/${checkpoint.id}/changes`)).json();
  expect(changes).toEqual({ files: ["a.txt"], workspace: ws, current: true, sharedWith: [{ id: root, title: "New thread" }] });

  expect((await desk.api(`/api/threads/${branch}/rewind`, { checkpointEventId: checkpoint.id, files: ["a.txt"] })).status).toBe(200);
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("before\n");
  expect(ofType(branch, "checkpoint.restored").map((event) => event.data)).toEqual([expect.objectContaining({ checkpointEventId: checkpoint.id, files: ["a.txt"] })]);
});

test("a rewind holds every thread of the chat in that folder until its note is stored", async () => {
  const { ws, checkpoint } = await laterStepChangedAFile();
  const sibling = (await fork(root, { at: reply.id, how: "after" })).json.thread;
  const rewind = { checkpointEventId: checkpoint.id, files: ["a.txt"] };
  desk.running.add(sibling);
  const refused = await desk.api(`/api/threads/${root}/rewind`, rewind);
  expect([refused.status, await refused.text()]).toEqual([409, `Stop the replies in this chat's branches that work in ${ws} first.`]);
  desk.running.delete(sibling);

  const hold = spyOn(desk.deps.replies, "hold");
  const notesAtRelease: number[] = [];
  spyOn(desk.deps.replies, "release").mockImplementation(() => void notesAtRelease.push(ofType(root, "msg.system").length));
  expect((await desk.api(`/api/threads/${root}/rewind`, rewind)).status).toBe(200);
  expect(hold.mock.calls.map(([thread]) => thread).sort()).toEqual([root, sibling].sort());
  expect(notesAtRelease).toEqual([1, 1]);
});

test("a fork made while a rewind restores the chat's folder waits for the rewind's note", async () => {
  desk.stop();
  // The root's first step writes a.txt; the next, the branch's, writes b.txt.
  let steps = 0;
  const llm = createFakeLlm((req) => {
    const answersResults = JSON.stringify(req.messages.at(-1)).includes("tool_result");
    if (answersResults) return { text: "done" };
    const path = steps++ === 0 ? "a.txt" : "b.txt";
    return { text: "", toolCalls: [{ name: "write_file", input: { path, content: "written\n" } }] };
  });
  let replies!: ReturnType<typeof createReplies>;
  desk = startDesk({
    replies: (core) => {
      const checkpoint = (folder: string) => snapshot(folder, { storeRoot: core.storeRoot });
      const ownerRules = () => [{ tool: "*", effect: "allow" as const }];
      replies = createReplies({ ...core, node: "node-test", llm, maxTokens: 1000, tools: [writeFileTool], checkpoint, ownerRules, limits: () => DEFAULT_LIMITS });
      return replies;
    },
  });
  const main = ((await (await desk.api("/api/threads", {})).json()) as { id: string }).id;
  await desk.api(`/api/threads/${main}/messages`, { text: "write a", clientId: "c1" });
  while (replies.isRunning(main)) await Bun.sleep(5);

  // The restore goes on once the fork has stored its branch or waits for the rewind.
  const forkArrived = Promise.withResolvers<void>();
  desk.bus.subscribe((frame) => frame.type === "event" && frame.event.thread !== main && forkArrived.resolve());
  const untilReleased = desk.deps.replies.untilReleased;
  spyOn(desk.deps.replies, "untilReleased").mockImplementation((thread) => {
    forkArrived.resolve();
    return untilReleased(thread);
  });
  const restore = desk.deps.checkpoints.restore;
  const restoring = Promise.withResolvers<void>();
  desk.deps.checkpoints.restore = async (folder, commit) => {
    restoring.resolve();
    await forkArrived.promise;
    return restore(folder, commit);
  };
  const checkpoint = ofType(main, "checkpoint.created")[0]!;
  const rewinding = desk.api(`/api/threads/${main}/rewind`, { checkpointEventId: checkpoint.id, files: ["a.txt"] });
  await restoring.promise;
  // "Retry in new branch" on the root's message.
  const forked = await desk.api(`/api/threads/${main}/branch`, { at: ofType(main, "msg.user")[0]!.id, how: "after", clientId: "k1" });
  expect((await rewinding).status).toBe(200);
  const branch = ((await forked.json()) as { thread: string }).thread;
  while (replies.isRunning(branch)) await Bun.sleep(5);

  // The branch was made, and its step ran, after the note: the rewind
  // restored only what the owner confirmed, and the branch's write stays.
  const note = ofType(main, "msg.system").at(-1)!;
  expect(threadEvents(desk.db, branch)[0]!.cursor).toBeGreaterThan(note.cursor);
  expect(ofType(main, "checkpoint.restored")[0]!.data).toMatchObject({ files: ["a.txt"] });
  expect(readFileSync(join(desk.deps.defaults.workspace, "b.txt"), "utf8")).toBe("written\n");
}, 30_000);

// Three threads hold your first message: the root, a branch after the reply
// and a side question. An Edit of it holds none of it.
async function threadsHoldingFirst() {
  const sibling = (await fork(root, { at: reply.id, how: "after" })).json.thread;
  const edited = (await fork(root, { at: first.id, how: "edit" })).json.thread;
  add("side", "thread.created", { ...createdOf(root), kind: "btw", branch: { chat: root, from: root, after: reply.id, through: reply.id, how: "btw" } });
  return { sibling, edited };
}

test("redacting waits for every running thread whose view holds the event", async () => {
  const { sibling, edited } = await threadsHoldingFirst();
  const redactFirst = () => desk.api(`/api/threads/${root}/redact`, { eventId: first.id, reason: "leak" });
  for (const holder of [sibling, "side"]) {
    desk.running.add(holder);
    const refused = await redactFirst();
    expect([refused.status, await refused.text()]).toEqual([409, "Stop the replies in this chat's branches before redacting."]);
    desk.running.delete(holder);
  }
  desk.running.add(edited);
  expect((await redactFirst()).status).toBe(200);
  expect(ofType(root, "event.redacted")).toHaveLength(1);
});

test("shared lists every thread of the chat whose view holds the event, archived ones too", async () => {
  const { sibling } = await threadsHoldingFirst();
  add(sibling, "thread.archived", { archived: true });
  const shared = await (await desk.api(`/api/threads/${root}/shared?event=${first.id}`)).json();
  const expected = [{ id: root, archived: false }, { id: sibling, archived: true }, { id: "side", archived: false }];
  expect(shared.branches.map(({ id, archived }: any) => ({ id, archived }))).toEqual(expect.arrayContaining(expected));
  expect(shared.branches).toHaveLength(3);
  expect(shared.branches.every((branch: any) => branch.title === "New thread")).toBe(true);
  expect((await desk.api(`/api/threads/${root}/shared`)).status).toBe(400);
  expect((await desk.api(`/api/threads/nope/shared?event=${first.id}`)).status).toBe(404);
});

test("finding who holds an event builds each view once, and none where the event can't be", async () => {
  // A chain of four branches, each forked from the last after your first
  // exchange, and an Edit of your first message, which keeps none of it.
  const chain: string[] = [];
  let from = root;
  for (let depth = 1; depth <= 4; depth++) {
    from = (await fork(from, { at: reply.id, how: "after" })).json.thread;
    chain.push(from);
  }
  const edited = (await fork(root, { at: first.id, how: "edit" })).json.thread;
  const forkPrefix = spyOn(view, "forkPrefix");
  const holders = (event: StoredEvent) => sharedBy(desk.db, root, event.id).map((holder) => holder.id).sort();
  expect(holders(first)).toEqual([root, ...chain].sort());
  expect(forkPrefix).toHaveBeenCalledTimes(5);

  // A message stored in the edited branch is held there and in a Retry of
  // it; the chain's views are never built.
  const own = add(edited, "msg.user", { text: "edited", clientId: "u9" });
  const retry = (await fork(edited, { at: own.id, how: "after" })).json.thread;
  forkPrefix.mockClear();
  expect(holders(own)).toEqual([edited, retry].sort());
  expect(forkPrefix).toHaveBeenCalledTimes(2);
  forkPrefix.mockRestore();
});

// A record of another program's chat (docs/spec/import.md, decision 3):
// nothing replies in it, forks it or asks beside it.
test("an imported record refuses a message, a branch, a side question and a subtask", async () => {
  const record = createdEvent({ source: "codex", id: "s1", title: "Old chat", items: [], skipped: {} }, "rec", "b1");
  add(record.thread, record.type, record.data);
  const said = add("rec", "import.message", { i: 0, role: "assistant", text: "hello" });
  const refused = { status: 409, text: "This chat was imported. Continue it to reply." };
  const before = threadEvents(desk.db, "rec").length;

  const message = await desk.api("/api/threads/rec/messages", { text: "hi", clientId: "m1" });
  expect({ status: message.status, text: await message.text() }).toEqual(refused);
  expect(await fork("rec", { at: said.id, how: "after" })).toEqual(refused);
  for (const how of ["btw", "subtask"]) {
    const res = await desk.api(`/api/threads/rec/${how}`, { text: "why?", clientId: crypto.randomUUID() });
    expect({ status: res.status, text: await res.text() }).toEqual(refused);
  }
  expect(threadEvents(desk.db, "rec").length).toBe(before);
});

// The model and effort pickers show on a record until the page knows records
// apart, and their route must still write nothing into it.
test("an imported record refuses a model or effort change, and the owner's last pick survives", async () => {
  const record = createdEvent({ source: "codex", id: "s1", title: "Old chat", items: [], skipped: {} }, "rec", "b1");
  add(record.thread, record.type, record.data);
  await desk.api("/api/threads", { model: "fake" });
  const lastFile = join(desk.deps.settingsFile, "..", "last-model.json");
  const lastBefore = readFileSync(lastFile, "utf8");
  const before = threadEvents(desk.db, "rec").length;
  const refused = { status: 409, text: "This chat was imported. Continue it to reply." };

  for (const body of [{ model: "typed-model" }, { effort: "high" }]) {
    const res = await desk.api("/api/threads/rec/settings", body);
    expect({ status: res.status, text: await res.text() }).toEqual(refused);
  }
  expect(threadEvents(desk.db, "rec").length).toBe(before);
  expect(readFileSync(lastFile, "utf8")).toBe(lastBefore);
});
