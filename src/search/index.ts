// Full-text search over every thread. It is a projection of the event log, kept
// in its own FTS5 table: dropping the table and starting again rebuilds it, so
// nothing in the core knows it exists. One row per event, with the event's
// cursor as the row id, so replacing or removing an event's row is a key lookup.
// It lives in its own file, attached to the connection as "search", so the
// pre-migration backup of desk.db (VACUUM INTO) never gets a copy of the words
// that a later redaction would have to chase.
import type { Database } from "bun:sqlite";
import { replyText } from "../llm/content.ts";
import { eventsAfter, threadEvents } from "../store/events.ts";
import { REDACTED } from "../store/redact.ts";
import type { EventData, StoredEvent } from "../types.ts";

export type SearchHit = { thread: string; eventId: string; snippet: string };

export type SearchIndex = {
  // Indexes every event written since the last call. Cheap when there are none.
  catchUp(): void;
  search(query: string, limit: number): SearchHit[];
};

const BATCH = 500;
const MAX_WORDS = 10;
// snippet() counts tokens, so one pasted key or dump would come back whole.
const SNIPPET_CHARS = 300;

// What a search finds in an event: the owner's words, the model's text blocks
// (never its thinking or tool calls) and titles. An imported record's user and
// assistant messages count the same way; its tool calls, results, system notes
// and thinking do not. An automatic title is the
// first message's own first line, so it would only make that hit appear twice.
// A new thread's title is not indexed: it is nearly always the default, which
// would crowd every search for "new" or "thread" with one row per thread.
function textOf(event: StoredEvent): string {
  if (event.type === "thread.renamed") {
    const { title, auto } = event.data as EventData["thread.renamed"];
    return auto ? "" : title;
  }
  if (event.type === "msg.user") return (event.data as EventData["msg.user"]).text;
  if (event.type === "import.message") {
    const { role, text } = event.data as EventData["import.message"];
    return role === "user" || role === "assistant" ? text : "";
  }
  if (event.type === "msg.assistant") {
    return replyText((event.data as EventData["msg.assistant"]).content, "\n");
  }
  return "";
}

// Every word becomes a quoted phrase, so the query can't use FTS5's own syntax
// (NEAR, column filters, `*`): what the owner types is only ever words. A NUL
// would end the quoted string, so it separates words like a space. Each
// phrase costs time in proportion to its matches, so repeats are dropped and
// only the first few words are used.
function asPhrases(query: string): string {
  const words = query.split(/[\s\u0000]+/).filter((word) => word !== "");
  const distinct = [...new Set(words.map((word) => word.toLowerCase()))].slice(0, MAX_WORDS);
  return distinct.map((word) => `"${word.replaceAll('"', '""')}"`).join(" ");
}

function searchFilePath(db: Database): string {
  const isInMemory = db.filename === "" || db.filename === ":memory:";
  return isInMemory ? ":memory:" : `${db.filename}-search`;
}

// Tells the index to zero a deleted row's words in place instead of leaving
// them in the segments until a merge. False on a SQLite older than 3.42.
function turnOnSecureDelete(db: Database): boolean {
  try {
    db.run("INSERT INTO search.search_index (search_index, rank) VALUES ('secure-delete', 1)");
    return true;
  } catch {
    return false;
  }
}

// Null when this SQLite was built without FTS5, which turns search off.
export function createSearchIndex(db: Database): SearchIndex | null {
  try {
    const isAttached = db.query<{ name: string }, []>("PRAGMA database_list").all().some((attached) => attached.name === "search");
    if (!isAttached) db.run("ATTACH DATABASE ? AS search", [searchFilePath(db)]);
    db.run("PRAGMA search.journal_mode = WAL");
    db.run("PRAGMA search.secure_delete = ON");
    db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS search.search_index USING fts5(text, thread UNINDEXED, event UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')`);
  } catch {
    return null;
  }
  const hasSecureDelete = turnOnSecureDelete(db);
  db.run("CREATE TABLE IF NOT EXISTS search.search_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), cursor INTEGER NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS search.search_hidden (thread TEXT PRIMARY KEY)");
  const readCursor = db.query<{ cursor: number }, []>("SELECT cursor FROM search.search_cursor WHERE id = 1");
  const saveCursor = db.query("INSERT INTO search.search_cursor (id, cursor) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET cursor = excluded.cursor");
  const storedText = db.query<{ text: string }, [number]>("SELECT text FROM search.search_index WHERE rowid = ?");
  const removeRow = db.query("DELETE FROM search.search_index WHERE rowid = ?");
  const addRow = db.query("INSERT INTO search.search_index (rowid, text, thread, event) VALUES (?, ?, ?, ?)");
  // Hiding an imported batch only marks its thread. Deleting its rows would cost
  // time in proportion to the history imported (secure-delete rewrites every
  // row), and the rows of a hidden thread's later events would come back.
  const markHidden = db.query("INSERT OR IGNORE INTO search.search_hidden (thread) VALUES (?)");
  const unmarkHidden = db.query("DELETE FROM search.search_hidden WHERE thread = ?");
  const find = db.query<SearchHit, [string, number]>(
    // Newest first: bm25 ranking reads every match, which freezes desk on a common word.
    `SELECT thread, event AS eventId, substr(snippet(search_index, 0, '', '', '…', 16), 1, ${SNIPPET_CHARS}) AS snippet
     FROM search.search_index
     WHERE search_index MATCH ? AND thread NOT IN (SELECT thread FROM search.search_hidden)
     ORDER BY rowid DESC LIMIT ?`,
  );

  // Rows whose text is unchanged are left alone: with secure-delete, replacing
  // a row costs a rewrite of its words, and a redaction touches few of them.
  function indexEvent(event: StoredEvent): void {
    const text = textOf(event);
    const hasText = text.trim() !== "" && text !== REDACTED;
    const newText = hasText ? text : "";
    const oldText = storedText.get(event.cursor)?.text ?? "";
    if (newText === oldText) return;
    removeRow.run(event.cursor);
    if (hasText) addRow.run(event.cursor, text, event.thread, event.id);
  }

  // A redaction rewrites earlier events in place, so the rows of the whole
  // thread are made again from what the log holds now.
  function reindexThread(thread: string): void {
    for (const event of threadEvents(db, thread)) indexEvent(event);
  }

  // The old text stays in freed pages until the WAL reaches the file, so a
  // redaction empties the WAL, as redact() does for the log (waiting for no
  // reader). Without secure-delete it also merges the segments that still hold
  // the old words, which rewrites the whole index.
  function scrub(): void {
    if (!hasSecureDelete) db.run("INSERT INTO search.search_index (search_index) VALUES ('optimize')");
    const { timeout } = db.query("PRAGMA busy_timeout").get() as { timeout: number };
    db.run("PRAGMA busy_timeout = 0");
    const { busy } = db.query("PRAGMA search.wal_checkpoint(TRUNCATE)").get() as { busy: number };
    db.run(`PRAGMA busy_timeout = ${timeout}`);
    if (busy !== 0) console.warn("desk: search's index may still hold redacted text in the WAL, because another program has the database open");
  }

  function catchUp(): void {
    let needsScrub = false;
    for (;;) {
      const events = eventsAfter(db, readCursor.get()?.cursor ?? 0, BATCH);
      const last = events.at(-1);
      if (!last) break;
      db.transaction(() => {
        for (const event of events) {
          if (event.type === "import.hidden") {
            const { hidden } = event.data as EventData["import.hidden"];
            if (hidden) markHidden.run(event.thread);
            else unmarkHidden.run(event.thread);
            continue;
          }
          if (event.type !== "event.redacted") {
            indexEvent(event);
            continue;
          }
          reindexThread(event.thread);
          needsScrub = true;
        }
        saveCursor.run(last.cursor);
      })();
    }
    if (needsScrub) scrub();
  }

  return {
    catchUp,
    search(query, limit) {
      const phrases = asPhrases(query);
      if (phrases === "") return [];
      return find.all(phrases, limit);
    },
  };
}
