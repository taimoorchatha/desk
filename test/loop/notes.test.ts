// Operator notes in the request, checked against the fake model's placement rules.
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { LlmRequest, StoredEvent } from "../../src/types.ts";

const clock = createClock();
const NOTE = "The owner rewound workspace files to before step 1; 2 files were restored. Re-read files before editing them.";
let db: Database;

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function append(type: string, data: unknown, parent?: string): StoredEvent {
  return appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
function reply(parent: StoredEvent, content: unknown[]): StoredEvent {
  return append("msg.assistant", { executionId: "e1", model: "m", content, stopReason: "end_turn", usage }, parent.id);
}

function rewind() {
  append("checkpoint.restored", { checkpointEventId: "c1", files: ["a.txt", "b.txt"] });
  append("msg.system", { text: NOTE });
}

const request = () => buildRequest(threadEvents(db, "t1"), { maxTokens: 100 });
// Resolves when the fake model accepts the request's placement.
const fakeAccepts = (req: LlmRequest) => createFakeLlm([{ text: "ok" }]).stream(req, () => {}, new AbortController().signal);
const text = (value: string) => ({ type: "text" as const, text: value });
const filesBlock = text("Files the rewind restored:\na.txt\nb.txt");

function thread(model: string) {
  append("thread.created", { title: "T", model, effort: "medium", system: "s" });
  const first = append("msg.user", { text: "hi", clientId: "1" });
  reply(first, [{ type: "text", text: "hello", citations: null }]);
}

test("a note stored while idle waits for the next user message, then goes right after it as user text", async () => {
  thread("claude-opus-5-5");
  rewind();
  const before = request();
  expect(before.messages.map((message) => message.role)).toEqual(["user", "assistant"]);

  const next = append("msg.user", { text: "go on", clientId: "2" });
  const after = request();
  expect(after.messages.slice(2)).toEqual([{ role: "user", content: [text("go on"), filesBlock, text(NOTE)] }]);
  await fakeAccepts(after);

  // The answer to it extends the request exactly: the note keeps its place.
  reply(next, [{ type: "text", text: "re-reading", citations: null }]);
  const extended = request();
  expect(extended.messages.slice(0, after.messages.length)).toEqual(after.messages);
  expect(extended.messages.at(-1)?.role).toBe("assistant");
  await expect(fakeAccepts(extended)).resolves.toBeDefined();
});

test("with tool results at the end of an idle thread, the note follows them and the new text", async () => {
  append("thread.created", { title: "T", model: "claude-opus-5-5", effort: "medium", system: "s" });
  const first = append("msg.user", { text: "run it", clientId: "1" });
  reply(first, [{ type: "tool_use", id: "toolu_1", name: "run_command", input: {}, caller: { type: "direct" } }]);
  append("tool.ended", { executionId: "e1", callId: "toolu_1", status: "aborted", output: "Stopped", ms: 0 });
  rewind();
  append("msg.user", { text: "again", clientId: "2" });

  const req = request();
  const result = { type: "tool_result" as const, tool_use_id: "toolu_1", content: "Stopped", is_error: true };
  expect(req.messages.slice(2)).toEqual([{ role: "user", content: [result, text("again"), filesBlock, text(NOTE)] }]);
  await fakeAccepts(req);
});

test("every model gets the note as user text, so a later message in its turn can follow it", async () => {
  for (const model of ["claude-opus-5-5", "claude-sonnet-5"]) {
    db = openDb(":memory:");
    migrate(db, coreMigrations);
    thread(model);
    rewind();
    append("msg.user", { text: "go on", clientId: "2" });
    append("msg.user", { text: "and this", clientId: "3" });
    const req = request();
    expect(req.messages[2]).toEqual({ role: "user", content: [text("go on"), filesBlock, text(NOTE), text("and this")] });
    await fakeAccepts(req);
  }
});

test("the fake model rejects a system message after an assistant turn, and a user message after a system one", async () => {
  const base = { model: "m", effort: "medium" as const, system: "s", tools: [], maxTokens: 10 };
  const user = { role: "user" as const, content: "hi" };
  const assistant = { role: "assistant" as const, content: "hello" };
  const system = { role: "system" as const, content: "note" };
  await expect(fakeAccepts({ ...base, messages: [user, assistant, system] })).rejects.toThrow("doesn't follow a user turn");
  await expect(fakeAccepts({ ...base, messages: [user, system, user] })).rejects.toThrow("user message right after a system message");
  await expect(fakeAccepts({ ...base, messages: [system, user] })).rejects.toThrow("doesn't follow a user turn");
  await expect(fakeAccepts({ ...base, messages: [user, system] })).resolves.toBeDefined();
  await expect(fakeAccepts({ ...base, messages: [user, system, assistant] })).resolves.toBeDefined();
});
