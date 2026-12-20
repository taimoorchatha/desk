// Redacting a message of an imported record also blanks the transcript note
// of every chat continued from it, each by its own event.redacted.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChatItem, createdEvent, messageEvents } from "../../src/import/events.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { appendEvent, eventsOfTypes, rebuildProjections, threadEvents } from "../../src/store/events.ts";
import { CONTINUATION_REDACTED, rewritesFor } from "../../src/store/redact.ts";
import type { EventData, StoredEvent } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";

const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-redact-continues-home-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let desk: ReturnType<typeof startDesk>;
beforeEach(() => {
  desk = startDesk();
});
afterEach(() => desk.stop());

const SECRET = "sk-test-WALRUS-0123456789";
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const ITEMS: ChatItem[] = [
  { kind: "message", role: "user", text: `my key is ${SECRET}` },
  { kind: "message", role: "assistant", text: "Noted.", model: "gpt-5.5-codex" },
];

function record(thread: string, items: ChatItem[]): void {
  const chat = { source: "codex", id: `codex-${thread}`, title: "Keys", items, skipped: {} };
  for (const input of [createdEvent(chat, thread, "batch-1"), ...messageEvents(chat, thread)]) {
    appendEvent(desk.db, desk.deps.node, desk.deps.clock, input);
  }
}

async function continued(thread: string, clientId: string): Promise<string> {
  const res = await desk.api(`/api/imports/records/${thread}/continue`, { how: "whole", text: "Go on", clientId });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

const redactIn = (thread: string, eventId: string) => desk.api(`/api/threads/${thread}/redact`, { eventId, reason: "leaked key" });
const messagesOf = (thread: string) => eventsOfTypes(desk.db, ["import.message"], thread);
const noteOf = (thread: string) => threadEvents(desk.db, thread).find((event) => event.type === "msg.system")!;
const noteText = (thread: string) => (noteOf(thread).data as EventData["msg.system"]).text;
const redactionsIn = (thread: string) =>
  threadEvents(desk.db, thread)
    .filter((event) => event.type === "event.redacted")
    .map((event) => (event.data as EventData["event.redacted"]).target);

// The chat's first reply, made from the transcript before any redaction:
// adaptive thinking quotes what the note held.
function replied(thread: string): void {
  const user = threadEvents(desk.db, thread).findLast((event) => event.type === "msg.user")!;
  const content = [
    { type: "thinking", thinking: `The record shows the key ${SECRET}; I won't repeat it.`, signature: "sig" },
    { type: "text", text: "Ok." },
  ];
  const reply = { executionId: `e-${thread}`, model: "fake", content, stopReason: "end_turn", usage };
  appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread, type: "msg.assistant", parent: user.id, data: reply });
}

// The chat's next request, after a second message.
function nextRequest(thread: string): string {
  appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread, type: "msg.user", data: { text: "And?", clientId: crypto.randomUUID() } });
  return JSON.stringify(buildRequest(threadEvents(desk.db, thread), { maxTokens: 1000 }));
}

function projections(db: Database) {
  return {
    threads: db.query("SELECT * FROM threads ORDER BY id").all(),
    clientIds: db.query("SELECT * FROM client_ids ORDER BY thread, client_id").all(),
    images: db.query("SELECT * FROM thread_images ORDER BY chat").all(),
  };
}

test("redacting a record's message blanks the note of a chat continued from it, and leaves its next request", async () => {
  record("rec", ITEMS);
  record("other", ITEMS);
  const chat = await continued("rec", "c-1");
  const unrelated = await continued("other", "c-2");
  replied(chat);
  replied(unrelated);
  const plain = ((await (await desk.api("/api/threads", { model: "fake" })).json()) as { id: string }).id;
  expect(noteText(chat)).toContain(SECRET);
  const untouched = [unrelated, plain, "other"].map((thread) => threadEvents(desk.db, thread));

  expect((await redactIn("rec", messagesOf("rec")[0]!.id)).status).toBe(200);
  expect(noteText(chat)).toBe(CONTINUATION_REDACTED);
  expect(redactionsIn(chat)).toEqual([noteOf(chat).id]);
  // The reply's signed thinking stays stored; requests leave it out (m3.md).
  const stored = threadEvents(desk.db, chat).filter((event) => event.type !== "msg.assistant");
  expect(JSON.stringify(stored)).not.toContain(SECRET);
  expect([unrelated, plain, "other"].map((thread) => threadEvents(desk.db, thread))).toEqual(untouched);
  const before = projections(desk.db);
  rebuildProjections(desk.db);
  expect(projections(desk.db)).toEqual(before);

  expect(nextRequest(chat)).not.toContain(SECRET);
  expect(nextRequest(unrelated)).toContain(SECRET);
});

test("a browser holding the old note rewrites it to the same text the server stored", async () => {
  record("rec", ITEMS);
  const chat = await continued("rec", "c-1");
  const held: StoredEvent[] = threadEvents(desk.db, chat);
  const note = held.find((event) => event.type === "msg.system")!;
  expect((await redactIn("rec", messagesOf("rec")[0]!.id)).status).toBe(200);
  expect(rewritesFor(note, held).get(note.id)).toEqual(noteOf(chat).data);
});

test("a message imported after the chat read the record leaves its note, and a blanked note isn't redacted twice", async () => {
  record("rec", ITEMS);
  const chat = await continued("rec", "c-1");
  const later = { ...(messagesOf("rec")[1]!.data as EventData["import.message"]), text: "said later" };
  const added = appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: "rec", type: "import.message", data: later });

  expect((await redactIn("rec", added.id)).status).toBe(200);
  expect(noteText(chat)).toContain(SECRET);
  expect(redactionsIn(chat)).toEqual([]);

  expect((await redactIn("rec", messagesOf("rec")[0]!.id)).status).toBe(200);
  expect((await redactIn("rec", messagesOf("rec")[1]!.id)).status).toBe(200);
  expect(redactionsIn(chat)).toEqual([noteOf(chat).id]);
});

test("redacting the note in the continued chat itself says what went", async () => {
  record("rec", ITEMS);
  const chat = await continued("rec", "c-1");
  replied(chat);
  expect((await redactIn(chat, noteOf(chat).id)).status).toBe(200);
  expect(noteText(chat)).toBe(CONTINUATION_REDACTED);
  expect(nextRequest(chat)).not.toContain(SECRET);
});

test("a record's message isn't redacted while a chat continued from it is replying", async () => {
  record("rec", ITEMS);
  const chat = await continued("rec", "c-1");
  const message = messagesOf("rec")[0]!.id;
  desk.running.add(chat);
  expect((await redactIn("rec", message)).status).toBe(409);
  expect(noteText(chat)).toContain(SECRET);
  desk.running.delete(chat);
  expect((await redactIn("rec", message)).status).toBe(200);
});

// A summary chat of `thread` whose reply is done, as the reply loop stores it.
async function summarized(thread: string, text: string): Promise<{ summary: string; reply: StoredEvent }> {
  const res = await desk.api(`/api/imports/records/${thread}/continue`, { how: "summarize", clientId: crypto.randomUUID() });
  const summary = ((await res.json()) as { id: string }).id;
  const append = (type: string, data: unknown, parent?: string) => appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: summary, type, data, parent });
  const user = threadEvents(desk.db, summary).at(-1)!;
  append("execution.started", { executionId: "es" });
  const reply = append("msg.assistant", { executionId: "es", model: "fake", content: [{ type: "text", text }], stopReason: "end_turn", usage }, user.id);
  append("execution.ended", { executionId: "es", outcome: "done" });
  return { summary, reply };
}

test("redacting a summary chat's reply blanks the note of a chat continued from that summary", async () => {
  const CODENAME = "PROJECT-NIGHTJAR-7731";
  record("rec", [
    { kind: "message", role: "user", text: "plan the launch" },
    { kind: "message", role: "assistant", text: "Planned.", model: "gpt-5.5-codex" },
  ]);
  const { summary, reply } = await summarized("rec", `Launch plan for ${CODENAME}.`);
  const res = await desk.api("/api/imports/records/rec/continue", { how: "summary", summary, text: "Go on", clientId: "c-2" });
  const chat = ((await res.json()) as { id: string }).id;
  expect(noteText(chat)).toContain(CODENAME);
  replied(chat);

  expect((await redactIn(summary, reply.id)).status).toBe(200);
  expect(noteText(chat)).toBe(CONTINUATION_REDACTED);
  expect(redactionsIn(chat)).toEqual([noteOf(chat).id]);
  expect(nextRequest(chat)).not.toContain(CODENAME);
});

// n messages of 1,000 characters after one holding the secret.
function longRecord(thread: string, n: number): void {
  const items: ChatItem[] = [{ kind: "message", role: "user", text: `my key is ${SECRET}` }];
  for (let i = 1; i <= n; i++) items.push({ kind: "message", role: i % 2 ? "assistant" : "user", text: `message ${i} `.padEnd(1_000, "."), model: "m" } as ChatItem);
  record(thread, items);
}
const windowOf = (contextWindow: number) => {
  desk.deps.models = async () => [{ id: "fake", name: "fake", contextWindow, efforts: ["low", "medium", "high"] }];
};
const continuesOf = (thread: string) => (threadEvents(desk.db, thread)[0]!.data as EventData["thread.created"]).continues!;
const indexOf = (thread: string, id: string | undefined) => messagesOf(thread).findIndex((event) => event.id === id);

test("a 'recent' note that left the message out keeps its transcript; one that carried it is blanked", async () => {
  longRecord("rec", 30);
  windowOf(10_000);
  const res = await desk.api("/api/imports/records/rec/continue", { how: "recent", text: "Go on", clientId: "c-1" });
  const chat = ((await res.json()) as { id: string }).id;
  const before = noteText(chat);
  const first = indexOf("rec", continuesOf(chat).from);
  expect(first).toBeGreaterThan(1);
  expect(before).toContain(`message ${first} `);
  expect(before).not.toContain(`message ${first - 1} `);

  expect((await redactIn("rec", messagesOf("rec")[0]!.id)).status).toBe(200);
  expect((await redactIn("rec", messagesOf("rec")[first - 1]!.id)).status).toBe(200);
  expect(noteText(chat)).toBe(before);
  expect(redactionsIn(chat)).toEqual([]);
  expect((await redactIn("rec", messagesOf("rec")[first]!.id)).status).toBe(200);
  expect(noteText(chat)).toBe(CONTINUATION_REDACTED);
});

test("a 'summary' note goes when its summary chat's transcript held the message, though its own didn't", async () => {
  longRecord("rec", 80);
  windowOf(30_000);
  const { summary } = await summarized("rec", "We planned the launch.");
  const res = await desk.api("/api/imports/records/rec/continue", { how: "summary", summary, text: "Go on", clientId: "c-2" });
  const chat = ((await res.json()) as { id: string }).id;
  const summaryFirst = indexOf("rec", continuesOf(summary).from);
  const chatFirst = indexOf("rec", continuesOf(chat).from);
  expect(summaryFirst).toBeGreaterThan(0);
  expect(chatFirst).toBeGreaterThan(summaryFirst);
  const notes = [summary, chat].map(noteText);

  expect((await redactIn("rec", messagesOf("rec")[0]!.id)).status).toBe(200);
  expect([summary, chat].map(noteText)).toEqual(notes);
  expect((await redactIn("rec", messagesOf("rec")[summaryFirst]!.id)).status).toBe(200);
  expect([summary, chat].map(noteText)).toEqual([CONTINUATION_REDACTED, CONTINUATION_REDACTED]);
});
