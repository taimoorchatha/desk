import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClock } from "../../src/node/clock.ts";
import { createSearchIndex } from "../../src/search/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import type { EventData } from "../../src/types.ts";

let folder: string;
let db: Database;
const clock = createClock();

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "desk-search-import-"));
  db = openDb(join(folder, "desk.db"));
  migrate(db, coreMigrations);
});

afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

function append(thread: string, type: string, data: unknown) {
  return appendEvent(db, "node-test", clock, { thread, type, data });
}

type Message = Pick<EventData["import.message"], "role" | "text"> & Partial<EventData["import.message"]>;

// The record's own title and dates, as its source gave them.
type Facts = { title?: string; createdAt?: string; updatedAt?: string; completedAt?: string };

// A finished record: thread.created, its messages, then import.complete.
function importRecord(thread: string, batch: string, messages: Message[], facts: Facts = {}) {
  append(thread, "thread.created", {
    title: facts.title ?? "Imported chat",
    model: "unknown",
    effort: "medium",
    system: "",
    tools: [],
    kind: "imported",
    provider: "imported",
    imported: { source: "pi", id: thread, batch, format: 1, createdAt: facts.createdAt, updatedAt: facts.updatedAt },
  });
  messages.forEach((message, i) => append(thread, "import.message", { i, ...message }));
  append(thread, "import.complete", { messages: messages.length, hash: "h", updatedAt: facts.completedAt });
}
const hide = (thread: string, batch: string, hidden: boolean) => append(thread, "import.hidden", { batch, hidden });

function indexed() {
  const index = createSearchIndex(db)!;
  index.catchUp();
  return index;
}

test("an imported record's user and assistant text is found, with its thread", () => {
  importRecord("r1", "b1", [
    { role: "user", text: "How do I pickle a walrus?" },
    { role: "assistant", text: "Use plenty of brine, said the answer" },
  ]);
  const index = indexed();
  expect(index.search("walrus", 50)).toMatchObject([{ thread: "r1" }]);
  expect(index.search("brine", 50)).toMatchObject([{ thread: "r1" }]);
});

test("an imported record's tool calls, results, thinking and system notes are not found", () => {
  importRecord("r1", "b1", [
    { role: "system", text: "sysnoteword" },
    { role: "assistant", text: "visible answer", thinking: "thinkingword" },
    { role: "call", text: '{"command":"echo callword"}', name: "bash", call: "c1" },
    { role: "result", text: "resultword", call: "c1", status: "completed" },
  ]);
  const index = indexed();
  expect(index.search("visible", 50)).toHaveLength(1);
  for (const word of ["sysnoteword", "thinkingword", "callword", "resultword"]) {
    expect(index.search(word, 50)).toEqual([]);
  }
});

test("a hidden batch's hits are dropped, and only that batch's", () => {
  importRecord("r1", "b1", [{ role: "user", text: "kumquat in batch one" }]);
  importRecord("r2", "b2", [{ role: "user", text: "kumquat in batch two" }]);
  const index = indexed();
  expect(index.search("kumquat", 50)).toHaveLength(2);

  hide("r1", "b1", true);
  index.catchUp();

  expect(index.search("kumquat", 50).map((hit) => hit.thread)).toEqual(["r2"]);
});

test("a hide written while desk was off is applied when it starts again", () => {
  importRecord("r1", "b1", [{ role: "user", text: "persimmon note" }]);
  indexed();
  hide("r1", "b1", true);

  expect(indexed().search("persimmon", 50)).toEqual([]);
});

test("a hide and the record's messages indexed in one catch-up leave no hits", () => {
  importRecord("r1", "b1", [{ role: "user", text: "quince note" }]);
  hide("r1", "b1", true);

  expect(indexed().search("quince", 50)).toEqual([]);
});

test("restoring a hidden batch brings its hits back", () => {
  importRecord("r1", "b1", [{ role: "user", text: "lychee note" }]);
  const index = indexed();
  hide("r1", "b1", true);
  index.catchUp();
  expect(index.search("lychee", 50)).toEqual([]);

  hide("r1", "b1", false);
  index.catchUp();

  expect(index.search("lychee", 50)).toMatchObject([{ thread: "r1" }]);
});

test("a redacted imported message is no longer found", () => {
  importRecord("r1", "b1", [
    { role: "user", text: "my token is hamster-9921" },
    { role: "assistant", text: "an ordinary reply" },
  ]);
  const index = indexed();
  expect(index.search("hamster", 50)).toHaveLength(1);

  const target = threadEvents(db, "r1").find((event) => event.type === "import.message")!;
  redact(db, "node-test", clock, target, "leak");
  index.catchUp();

  expect(index.search("hamster", 50)).toEqual([]);
  expect(index.search("ordinary", 50)).toHaveLength(1);
});

test("redacting in a hidden record keeps it out of search after a restore of other records", () => {
  importRecord("r1", "b1", [{ role: "user", text: "damson secretish" }]);
  const index = indexed();
  hide("r1", "b1", true);
  index.catchUp();
  const target = threadEvents(db, "r1").find((event) => event.type === "import.message")!;
  redact(db, "node-test", clock, target, "leak");
  index.catchUp();
  expect(index.search("damson", 50)).toEqual([]);

  hide("r1", "b1", false);
  index.catchUp();
  expect(index.search("damson", 50)).toEqual([]);
});

test("hiding a record leaves its rows in place, so it costs nothing in proportion to its size", () => {
  importRecord("r1", "b1", [{ role: "user", text: "tamarind note" }, { role: "assistant", text: "tamarind reply" }]);
  const index = indexed();
  const countRows = () => (db.query("SELECT count(*) AS n FROM search.search_index").get() as { n: number }).n;
  const before = countRows();

  hide("r1", "b1", true);
  index.catchUp();

  expect(countRows()).toBe(before);
  expect(index.search("tamarind", 50)).toEqual([]);
});

test("a hidden record's title is not found, and a restore finds it", () => {
  importRecord("r1", "b1", [{ role: "user", text: "ordinary words" }]);
  const index = indexed();
  append("r1", "thread.renamed", { title: "mangosteen", auto: false });
  hide("r1", "b1", true);
  index.catchUp();
  expect(index.titles("mangosteen", 20, [])).toEqual([]);

  hide("r1", "b1", false);
  index.catchUp();
  expect(index.titles("mangosteen", 20, [])).toMatchObject([{ thread: "r1", title: "mangosteen" }]);
});

test("a hit carries its cursor, and an imported message's date is the source's", () => {
  importRecord("r1", "b1", [{ role: "user", text: "durian question", at: "2025-04-01T10:00:00Z" }]);
  const message = threadEvents(db, "r1").find((event) => event.type === "import.message")!;
  const [hit] = indexed().search("durian", 50);
  expect(hit).toMatchObject({ eventId: message.id, cursor: message.cursor, at: Date.parse("2025-04-01T10:00:00Z") });
});

test("a hidden record's hits are skipped without hiding a limit's worth of others", () => {
  importRecord("r1", "b1", [{ role: "user", text: "papaya one" }]);
  importRecord("r2", "b2", [{ role: "user", text: "papaya two" }]);
  const index = indexed();
  hide("r2", "b2", true);
  index.catchUp();

  expect(index.search("papaya", 1).map((hit) => hit.thread)).toEqual(["r1"]);
});

// threads.updated_at is when desk wrote the import, so ~2,300 records imported
// at once would all show that day and outrank every older desk chat.
test("a record's title hit has its source's date, and a desk chat newer than that ranks above it", () => {
  append("desk", "thread.created", { title: "Ferry times this week", model: "fake", effort: "medium", system: "s" });
  const own = { title: "Ferry booking from 2023", createdAt: "2023-03-14T09:00:00.000Z", updatedAt: "2023-03-14T09:00:00.000Z", completedAt: "2023-03-15T12:00:00.000Z" };
  importRecord("r1", "b1", [{ role: "user", text: "book a ferry", at: own.createdAt }], own);
  const hits = indexed().titles("ferry", 20, []);
  expect(hits.map((hit) => hit.thread)).toEqual(["desk", "r1"]);
  expect(hits[1]!.at).toBe(Date.parse(own.completedAt));
});

test("a record with no source dates is dated by its import, and later events don't move it", () => {
  importRecord("r1", "b1", [{ role: "user", text: "words" }], { title: "Quince notes" });
  const createdAt = threadEvents(db, "r1")[0]!.at;
  const index = indexed();
  append("r1", "thread.renamed", { title: "Quince notes, renamed", auto: false });
  index.catchUp();
  expect(index.titles("quince", 20, [])).toMatchObject([{ thread: "r1", at: parseInt(createdAt, 10) }]);
});

test("an index made before records had their own dates fills them from the log", () => {
  importRecord("r1", "b1", [{ role: "user", text: "words" }], { title: "Kumquat plans", updatedAt: "2024-06-01T00:00:00.000Z" });
  indexed();
  db.run("DROP TABLE search.search_record_at");
  expect(indexed().titles("kumquat", 20, [])).toMatchObject([{ thread: "r1", at: Date.parse("2024-06-01T00:00:00.000Z") }]);
});
