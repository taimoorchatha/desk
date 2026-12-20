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
