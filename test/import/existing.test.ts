import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createdEvent, importHash, messageEvents, type ChatItem, type ChatToImport } from "../../src/import/events.ts";
import { existingRecords, keyOf, planFor } from "../../src/import/existing.ts";
import { scanSecrets } from "../../src/import/secrets.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations } from "../../src/store/events.ts";
import type { AppendInput } from "../../src/types.ts";

const KEY = keyOf("work-harness", "c1");
const clock = createClock();

function freshDb(): Database {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  return db;
}

function chatOf(texts: string[]): ChatToImport {
  const items: ChatItem[] = texts.map((text) => ({ kind: "message", role: "user", text }));
  return { source: "work-harness", id: "c1", items, skipped: {} };
}

function append(db: Database, events: AppendInput[]): void {
  for (const event of events) appendEvent(db, "node-a", clock, event);
}

// The plan for reading `texts` again, as the worker would hash them.
function planOf(db: Database, texts: string[]) {
  const record = existingRecords(db).get(KEY);
  const items = chatOf(texts).items;
  const prefixHash = record === undefined ? undefined : importHash(items, record.messages);
  return planFor(record, { count: items.length, hash: importHash(items), prefixHash });
}

test("a record's key tells the same chat, a grown one and a changed one apart", () => {
  const db = freshDb();
  expect(planOf(db, ["a", "b"])).toEqual({ kind: "new" });
  append(db, [createdEvent(chatOf(["a", "b"]), "r1", "batch-1"), ...messageEvents(chatOf(["a", "b"]), "r1")]);

  expect(existingRecords(db).get(KEY)).toMatchObject({ thread: "r1", messages: 2, next: 2, finished: true, hash: importHash(chatOf(["a", "b"]).items) });
  expect(planOf(db, ["a", "b"])).toEqual({ kind: "same", thread: "r1" });
  expect(planOf(db, ["a", "b", "c"])).toEqual({ kind: "grown", thread: "r1", from: 2 });
  const today = new Date().toISOString().slice(0, 10);
  expect(planOf(db, ["a", "rewritten", "c"])).toEqual({ kind: "changed", since: today });
  expect(planOf(db, ["a"])).toEqual({ kind: "changed", since: today });
});

// A record imported before is hashed over the text as the scanner then left
// it; code with a lowercase "token" name was never replaced, so it must still
// hash the same, or every such chat would be copied whole as "changed".
test("a chat of ordinary code imported before still plans grown", () => {
  const db = freshDb();
  const first = ["Load the tokenizer.", "Done: tokenizer = AutoTokenizer.from_pretrained(model_name)"];
  append(db, [createdEvent(chatOf(first), "r1", "batch-1"), ...messageEvents(chatOf(first), "r1")]);
  const grown = [...first, "Thanks, now count the tokens."];
  const scrubbed = grown.map((text) => scanSecrets(text, "replace").text);
  expect(planOf(db, scrubbed)).toEqual({ kind: "grown", thread: "r1", from: 2 });
});

test("a record cut off mid-chat is unfinished, from its last item on", () => {
  const db = freshDb();
  const chat = chatOf(["a", "b", "c"]);
  append(db, [createdEvent(chat, "r1", "batch-1"), ...messageEvents(chat, "r1").slice(0, 2)]);
  expect(existingRecords(db).get(KEY)).toMatchObject({ messages: 0, next: 2, finished: false });
  expect(planOf(db, ["a", "b", "c"])).toEqual({ kind: "unfinished", thread: "r1", from: 2 });

  // A grown chat cancelled part way: its first part still has to match.
  append(db, messageEvents(chat, "r1", 2));
  append(db, messageEvents(chatOf(["a", "b", "c", "d", "e"]), "r1", 3).slice(0, 1));
  expect(existingRecords(db).get(KEY)).toMatchObject({ messages: 3, next: 4, finished: false });
  expect(planOf(db, ["a", "b", "c", "d", "e"])).toEqual({ kind: "unfinished", thread: "r1", from: 4 });
  expect(planOf(db, ["x", "b", "c", "d", "e"]).kind).toBe("changed");
});

test("a hidden record's key no longer counts, and the newest record of a key wins", () => {
  const db = freshDb();
  append(db, [createdEvent(chatOf(["a"]), "r1", "batch-1"), ...messageEvents(chatOf(["a"]), "r1")]);
  append(db, [createdEvent(chatOf(["b"]), "r2", "batch-2"), ...messageEvents(chatOf(["b"]), "r2")]);
  expect(existingRecords(db).get(KEY)!.thread).toBe("r2");

  append(db, [{ thread: "r2", type: "import.hidden", data: { batch: "batch-2", hidden: true } }]);
  expect(existingRecords(db).get(KEY)!.thread).toBe("r1");
  append(db, [{ thread: "r1", type: "import.hidden", data: { batch: "batch-1", hidden: true } }]);
  expect(existingRecords(db).has(KEY)).toBe(false);
  expect(planOf(db, ["a"])).toEqual({ kind: "new" });

  append(db, [{ thread: "r1", type: "import.hidden", data: { batch: "batch-1", hidden: false } }]);
  expect(existingRecords(db).get(KEY)!.thread).toBe("r1");
});

test("only imported threads are records", () => {
  const db = freshDb();
  append(db, [{ thread: "t1", type: "thread.created", data: { title: "Mine", model: "m", effort: "medium", system: "" } }]);
  expect(existingRecords(db).size).toBe(0);
});
