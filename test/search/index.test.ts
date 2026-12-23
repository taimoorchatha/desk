import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClock } from "../../src/node/clock.ts";
import { createSearchIndex } from "../../src/search/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";

let folder: string;
let db: Database;
const clock = createClock();

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "desk-search-"));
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
const say = (thread: string, text: string) => append(thread, "msg.user", { text, clientId: `c-${Math.random()}` });
const created = (thread: string, title = "New thread") =>
  append(thread, "thread.created", { title, model: "fake", effort: "medium", system: "s" });

function indexed() {
  const index = createSearchIndex(db)!;
  index.catchUp();
  return index;
}

test("a message is found by a word in it, with its thread and event", () => {
  created("t1");
  const message = say("t1", "Please plan the Lisbon itinerary");
  const index = indexed();
  const [hit] = index.search("lisbon", 50);
  expect(hit).toMatchObject({ thread: "t1", eventId: message.id });
  expect(hit!.snippet).toContain("Lisbon");
});

test("the model's text is found, its thinking and tool calls are not", () => {
  created("t1");
  const content = [
    { type: "thinking", thinking: "secretplan", signature: "s" },
    { type: "tool_use", id: "x", name: "run_command", input: { command: "echo toolword" } },
    { type: "text", text: "The ferry leaves at dawn", citations: null },
  ];
  append("t1", "msg.assistant", { executionId: "e", model: "fake", content, stopReason: "end_turn", usage: {} });
  const index = indexed();
  expect(index.search("ferry", 50)).toHaveLength(1);
  expect(index.search("secretplan toolword", 50)).toEqual([]);
});

test("a redacted message is no longer found, and its old text is gone from the files", () => {
  created("t1");
  const leaked = say("t1", "my key is zebrafish-4471");
  say("t1", "an ordinary message");
  const index = indexed();
  expect(index.search("zebrafish", 50)).toHaveLength(1);

  const target = threadEvents(db, "t1").find((event) => event.id === leaked.id)!;
  redact(db, "node-test", clock, target, "leak");
  index.catchUp();

  expect(index.search("zebrafish", 50)).toEqual([]);
  expect(index.search("ordinary", 50)).toHaveLength(1);
  const files = ["desk.db", "desk.db-wal", "desk.db-search", "desk.db-search-wal"];
  for (const file of files) {
    const onDisk = readFileSync(join(folder, file));
    expect(onDisk.includes("zebrafish")).toBe(false);
  }
});

test("the index is not in desk.db, so a pre-migration backup never copies it", () => {
  created("t1");
  const leaked = say("t1", "my key is zebrafish4471");
  indexed();
  const backup = join(folder, "desk.db.backup");
  migrate(db, [...coreMigrations, { id: "core-999-next", sql: "CREATE TABLE next_release (a)" }], backup);
  const target = threadEvents(db, "t1").find((event) => event.id === leaked.id)!;
  redact(db, "node-test", clock, target, "leak");
  indexed();
  db.close();
  expect(readFileSync(backup).includes("zebrafish4471")).toBe(false);
  db = openDb(join(folder, "desk.db"));
});

test("a redaction doesn't merge the whole index, which would freeze desk on a big history", () => {
  created("t1");
  const index = createSearchIndex(db)!;
  for (let i = 0; i < 3; i++) {
    say("t1", `batch ${i} filler`);
    index.catchUp();
  }
  const leaked = say("t1", "my key is zebrafish4471");
  index.catchUp();
  const segments = () => db.query<{ count: number }, []>("SELECT count(DISTINCT segid) AS count FROM search.search_index_idx").get()!.count;
  expect(segments()).toBeGreaterThan(1);

  const target = threadEvents(db, "t1").find((event) => event.id === leaked.id)!;
  redact(db, "node-test", clock, target, "leak");
  index.catchUp();

  expect(index.search("zebrafish", 50)).toEqual([]);
  expect(segments()).toBeGreaterThan(1);
});

test("after a restart it indexes what was missed, and only that", () => {
  created("t1");
  say("t1", "before the restart");
  indexed();
  say("t1", "written while desk was off");

  const restarted = indexed();
  expect(restarted.search("restart", 50)).toHaveLength(1);
  expect(restarted.search("desk was off", 50)).toHaveLength(1);
});

test("a redaction made while desk was off is applied when it starts again", () => {
  created("t1");
  const leaked = say("t1", "token is hamster-9921");
  indexed();
  const target = threadEvents(db, "t1").find((event) => event.id === leaked.id)!;
  redact(db, "node-test", clock, target, "leak");

  expect(indexed().search("hamster", 50)).toEqual([]);
});

test("dropping the index and starting again rebuilds it from the log", () => {
  created("t1");
  say("t1", "rebuild me");
  indexed();
  db.run("DROP TABLE search.search_index");
  db.run("DROP TABLE search.search_cursor");
  expect(indexed().search("rebuild", 50)).toHaveLength(1);
});

test("a query with quotes, stars or FTS words can't break the search", () => {
  created("t1");
  say("t1", "plain words here");
  const index = indexed();
  for (const query of ['"', '"unterminated', "*", "pl*", "words OR", "NEAR(a b)", "text:words", "", "   ", "\u0000invoice", "a\u0000"]) {
    expect(() => index.search(query, 50)).not.toThrow();
  }
  expect(index.search("words OR", 50)).toEqual([]);
  expect(index.search("pl*", 50)).toEqual([]);
});

test("a NUL separates words like a space", () => {
  created("t1");
  say("t1", "quarterly invoice");
  expect(indexed().search("\u0000invoice\u0000quarterly", 50)).toHaveLength(1);
});

test("a thread's default title is not found, so it can't crowd out messages", () => {
  for (let i = 0; i < 60; i++) created(`t${i}`);
  const real = say("t7", "Rotate the new API key before Friday");
  const index = indexed();
  expect(index.search("new", 50).map((hit) => hit.eventId)).toEqual([real.id]);
  expect(index.titles("new", 20, ["New thread"])).toEqual([]);
});

test("the newest message comes first, with its cursor and date", () => {
  created("t1");
  const older = say("t1", "budget draft one");
  const newer = say("t1", "budget draft two");
  const hits = indexed().search("budget", 50);
  expect(hits.map((hit) => hit.eventId)).toEqual([newer.id, older.id]);
  expect(hits[0]).toMatchObject({ cursor: newer.cursor, at: parseInt(newer.at, 10) });
});

test("titles are found by part of a word, automatic ones too, and a title starting with the words ranks first", () => {
  created("t1");
  append("t1", "thread.renamed", { title: "Book the Lisbon ferry", auto: true });
  created("t2");
  append("t2", "thread.renamed", { title: "Lisbon trip budget", auto: true });
  created("t3");
  append("t3", "thread.renamed", { title: "Notes on ferries in Lisbon" });
  const index = indexed();
  // t3 is the newest, t2 starts with the words.
  expect(index.titles("lisb", 20, []).map((hit) => hit.thread)).toEqual(["t2", "t3", "t1"]);
  expect(index.titles("FERR lisbon", 20, []).map((hit) => hit.thread)).toEqual(["t3", "t1"]);
  expect(index.titles("lisbon", 1, []).map((hit) => hit.thread)).toEqual(["t2"]);
  expect(index.titles("ferry", 20, [])).toMatchObject([{ thread: "t1", title: "Book the Lisbon ferry" }]);
});

test("a rename left in an index from before titles had their own search is not a message hit", () => {
  created("t1");
  const rename = append("t1", "thread.renamed", { title: "Holiday budget" });
  const message = say("t1", "budget draft");
  const index = indexed();
  db.run("INSERT INTO search.search_index (rowid, text, thread, event) VALUES (?, 'Holiday budget', 't1', ?)", [rename.cursor, rename.id]);
  expect(index.search("budget", 50).map((hit) => hit.eventId)).toEqual([message.id]);
});

test("a query's repeated and surplus words don't multiply the work", () => {
  created("t1");
  const words = Array.from({ length: 12 }, (_, i) => `word${i}`);
  say("t1", words.slice(0, 10).join(" "));
  const index = indexed();
  expect(index.search(`${words.slice(0, 10).join(" ")} word10 word11`, 50)).toHaveLength(1);
  expect(index.search("Word0 word0 WORD0", 50)).toHaveLength(1);
});

test("a snippet stays short when a message is one long token", () => {
  created("t1");
  say("t1", `pasted blob ${"A".repeat(200_000)}`);
  const [hit] = indexed().search("blob", 50);
  expect(hit!.snippet.length).toBeLessThanOrEqual(300);
});

// FTS5's snippet() costs the square of a row's matches, and search runs on
// desk's one thread: a 1 MiB minified bundle searched for "e" took 58 s.
test("a 1 MiB message full of the word is answered well under 100 ms, its snippet around the word", () => {
  created("t1");
  say("t1", `${"x".repeat(1000)} Needle ${"e f(e) ".repeat(150_000)}`);
  const index = indexed();
  const started = performance.now();
  const [needle] = index.search("needle", 50);
  const [common] = index.search("e", 50);
  expect(performance.now() - started).toBeLessThan(100);
  expect(needle!.snippet).toStartWith("…");
  expect(needle!.snippet).toContain("Needle e f(e)");
  expect(needle!.snippet.length).toBeLessThanOrEqual(300);
  expect(common!.snippet.length).toBeLessThanOrEqual(300);
});

test("a snippet starts at the message when the word is near its start, and ends with it when short", () => {
  created("t1");
  say("t1", "Ferry to LISBON at dawn");
  expect(indexed().search("lisbon", 50)[0]!.snippet).toBe("Ferry to LISBON at dawn");
});

test("at most the limit comes back", () => {
  created("t1");
  for (let i = 0; i < 5; i++) say("t1", `needle ${i}`);
  expect(indexed().search("needle", 3)).toHaveLength(3);
});
