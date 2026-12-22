import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { CALL_CAP, type ChatToImport, createdEvent, importHash, messageEvents, TEXT_CAP } from "../../src/import/events.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, eventsAfter, listThreads, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import type { EventData, StoredEvent } from "../../src/types.ts";

const clock = createClock();
const SECRET = "sk-test-123";
let db: Database;

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function append(type: string, data: unknown): StoredEvent {
  return appendEvent(db, "node-a", clock, { thread: "r1", type, data });
}

const created: EventData["thread.created"] = {
  title: "Fix the flaky test",
  model: "gpt-5.5-codex",
  effort: "medium",
  system: "",
  tools: [],
  kind: "imported",
  provider: "imported",
  imported: { source: "codex", id: "s1", batch: "b1", format: 1 },
};

test("redacting an imported message blanks its text and thinking and keeps its place", () => {
  append("thread.created", created);
  const message = append("import.message", { i: 0, role: "assistant", text: `key ${SECRET}`, thinking: `use ${SECRET}`, id: "m1" });
  redact(db, "node-a", clock, message, "leaked key");

  const stored = threadEvents(db, "r1").find((event) => event.id === message.id)!;
  expect(stored.data).toEqual({ i: 0, role: "assistant", text: "[redacted]", thinking: "[redacted]", id: "m1" });
  expect(JSON.stringify(eventsAfter(db, 0)).includes(SECRET)).toBe(false);
});

test("a record is listed as imported, and the request builder sends none of it", () => {
  append("thread.created", created);
  append("import.message", { i: 0, role: "user", text: "Why does it flake?" });
  append("import.message", { i: 1, role: "assistant", text: "A race in setup." });
  append("import.complete", { messages: 2, hash: "h" });

  expect(listThreads(db)[0]).toMatchObject({ id: "r1", kind: "imported" });
  expect(buildRequest(threadEvents(db, "r1"), { maxTokens: 1000 }).messages).toEqual([]);
});

const chat: ChatToImport = {
  source: "codex",
  id: "s1",
  title: "Fix the flaky test",
  createdAt: "2026-08-12T14:03:00Z",
  model: "gpt-5.5-codex",
  cwd: "~/work/api",
  items: [
    { kind: "message", role: "user", text: "Why does it flake?", at: "2026-08-12T14:03:00Z", id: "m1" },
    { kind: "message", role: "assistant", text: "Let me run it.", thinking: "Run the tests.", model: "gpt-5.5-codex" },
    { kind: "call", id: "call_7", name: "shell", input: '{"command":["npm","test"]}' },
    { kind: "result", call: "call_7", status: "error", output: "1 failing" },
  ],
  skipped: { event_msg: 3 },
};

test("a chat becomes a record's thread.created, one import.message per item, then import.complete", () => {
  const events = [createdEvent(chat, "r1", "b1"), ...messageEvents(chat, "r1")];
  for (const event of events) append(event.type, event.data);

  const stored = threadEvents(db, "r1").map((event) => event.data);
  expect(stored[0]).toEqual({ ...created, model: "gpt-5.5-codex", imported: { source: "codex", id: "s1", batch: "b1", createdAt: "2026-08-12T14:03:00Z", cwd: "~/work/api", format: 1 } });
  expect(stored.slice(1, 5)).toEqual([
    { i: 0, role: "user", text: "Why does it flake?", at: "2026-08-12T14:03:00Z", id: "m1" },
    { i: 1, role: "assistant", text: "Let me run it.", thinking: "Run the tests.", model: "gpt-5.5-codex" },
    { i: 2, role: "call", text: '{"command":["npm","test"]}', name: "shell", call: "call_7" },
    { i: 3, role: "result", text: "1 failing", call: "call_7", status: "error" },
  ]);
  // The newest time the chat holds, so the list can sort by it.
  expect(stored[5]).toEqual({ messages: 4, hash: importHash(chat.items), skipped: { event_msg: 3 }, updatedAt: "2026-08-12T14:03:00Z" });
  expect(buildRequest(threadEvents(db, "r1"), { maxTokens: 1000 }).messages).toEqual([]);
});

test("a chat with no title or model still makes a record", () => {
  const bare = createdEvent({ source: "pi", id: "p1", items: [], skipped: {} }, "r2", "b1").data;
  expect(bare).toMatchObject({ title: "Imported chat", model: "unknown", provider: "imported", kind: "imported" });
  expect(messageEvents({ source: "pi", id: "p1", items: [], skipped: {} }, "r2").map((event) => event.data)).toEqual([
    { messages: 0, hash: importHash([]) },
  ]);
});

test("a grown chat goes on from the first item not yet written", () => {
  const events = messageEvents(chat, "r1", 3);
  expect(events.map((event) => event.type)).toEqual(["import.message", "import.complete"]);
  expect(events[0]!.data).toMatchObject({ i: 3, role: "result" });
  expect(events[1]!.data).toMatchObject({ messages: 4 });
});

test("text past its cap is cut and the cut counted; calls and results have the smaller cap", () => {
  const long = "a".repeat(TEXT_CAP + 5);
  const big = "b".repeat(CALL_CAP + 7);
  const items: ChatToImport["items"] = [
    { kind: "message", role: "assistant", text: long, thinking: long },
    { kind: "call", id: "c1", name: "write", input: big },
    { kind: "result", call: "c1", status: "completed", output: big },
  ];
  const [reply, call, result] = messageEvents({ ...chat, items }, "r1").map((event) => event.data as any);
  expect([reply.text.length, reply.thinking.length, reply.cut]).toEqual([TEXT_CAP, TEXT_CAP, 10]);
  expect([call.text.length, call.cut]).toEqual([CALL_CAP, 7]);
  expect([result.text.length, result.cut]).toEqual([CALL_CAP, 7]);
});

test("the hash tells the same chat, a grown one and a changed one apart", () => {
  const same = structuredClone(chat.items);
  const grown = [...chat.items, { kind: "message" as const, role: "user" as const, text: "Thanks" }];
  const changed = chat.items.map((item, index) => (index === 0 ? { ...item, text: "Why does it fail?" } : item));

  expect(importHash(same)).toBe(importHash(chat.items));
  expect(importHash(grown)).not.toBe(importHash(chat.items));
  expect(importHash(grown, chat.items.length)).toBe(importHash(chat.items));
  expect(importHash(changed as ChatToImport["items"], chat.items.length)).not.toBe(importHash(chat.items));
});

test("the hash keeps role and text apart, so moving a boundary changes it", () => {
  const a: ChatToImport["items"] = [{ kind: "message", role: "user", text: "ab" }, { kind: "message", role: "user", text: "c" }];
  const b: ChatToImport["items"] = [{ kind: "message", role: "user", text: "a" }, { kind: "message", role: "user", text: "bc" }];
  expect(importHash(a)).not.toBe(importHash(b));
});

test("a cap never keeps half of a two-unit character such as an emoji", () => {
  const items: ChatToImport["items"] = [
    { kind: "result", call: "c1", status: "completed", output: `${"a".repeat(CALL_CAP - 1)}😀tail` },
    { kind: "message", role: "assistant", text: `${"b".repeat(TEXT_CAP - 1)}🚀more` },
  ];
  const [result, reply] = messageEvents({ ...chat, items }, "r1").map((event) => event.data as any);
  expect([result.text.isWellFormed(), result.text.length, result.cut]).toEqual([true, CALL_CAP - 1, 6]);
  expect([reply.text.isWellFormed(), reply.text.length, reply.cut]).toEqual([true, TEXT_CAP - 1, 6]);
});

test("import.complete carries the hash the writer gives, so flag-only mode stores the scrubbed text's hash", () => {
  const scrubbed = chat.items.map((item, index) => (index === 0 ? { ...item, text: "key [redacted: api key]" } : item));
  const hash = importHash(scrubbed as ChatToImport["items"]);
  const events = messageEvents(chat, "r1", 0, hash);
  expect(events.at(-1)!.data).toMatchObject({ messages: 4, hash });
  expect(events[0]!.data).toMatchObject({ text: "Why does it flake?" });
});
