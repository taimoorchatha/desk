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

// `at` is in ms: when the message was written, by its source's clock for an
// imported one. `cursor` lets a record load the page around the hit.
export type SearchHit = { thread: string; eventId: string; cursor: number; at: number; snippet: string };
export type TitleHit = { thread: string; title: string; at: number };

export type SearchIndex = {
  // Indexes every event written since the last call. Cheap when there are none.
  catchUp(): void;
  search(query: string, limit: number): SearchHit[];
  // Chats whose title holds every word, automatic titles included. `untitled`
  // lists the default titles, which a new chat has and which would match "new".
  titles(query: string, limit: number, untitled: string[]): TitleHit[];
};

const BATCH = 500;
const MAX_WORDS = 10;
const SNIPPET_CHARS = 300;
// How much of the message a snippet shows before the word.
const SNIPPET_BEFORE = 60;

// What a search finds in an event: the owner's words and the model's text
// blocks (never its thinking or tool calls). An imported record's user and
// assistant messages count the same way; its tool calls, results, system notes
// and thinking do not. Titles are not indexed: titles() reads them from the
// threads table, which always holds the current one.
function textOf(event: StoredEvent): string {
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
function wordsOf(query: string): string[] {
  const words = query.split(/[\s\u0000]+/).filter((word) => word !== "");
  return [...new Set(words.map((word) => word.toLowerCase()))].slice(0, MAX_WORDS);
}

function asPhrases(query: string): string {
  return wordsOf(query).map((word) => `"${word.replaceAll('"', '""')}"`).join(" ");
}

// FTS5's snippet() costs the square of a row's matches, and search runs on
// desk's one thread, so a common word in a big pasted message froze desk for
// a minute. This is linear: the text around the first place any word appears,
// any case. A word FTS5 matched without its accents may not appear as typed;
// then the snippet is the message's start.
function snippetOf(text: string, words: string[]): string {
  const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
  const found = text.search(new RegExp(escaped.join("|"), "iu"));
  const start = Math.max(0, found - SNIPPET_BEFORE);
  // Room for the two ellipses.
  const end = Math.min(text.length, start + SNIPPET_CHARS - 2);
  const before = start > 0 ? "…" : "";
  const after = end < text.length ? "…" : "";
  // A cut can split a surrogate pair, which would show as a broken character.
  return (before + text.slice(start, end) + after).toWellFormed();
}

// An event's time is a clock string that starts with its milliseconds.
const msOf = (clock: string) => parseInt(clock, 10);

// A source's ISO time in ms, or NaN when it gave none or one that doesn't parse.
const sourceMsOf = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);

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
  // An index from before records had their own dates is filled from the log below.
  const hasRecordDates = db.query("SELECT 1 FROM search.sqlite_master WHERE name = 'search_record_at'").get() !== null;
  // A record's own date, by its source's clock, which threads.updated_at isn't:
  // that is when desk wrote the import. Desk's own chats have no row here.
  db.run("CREATE TABLE IF NOT EXISTS search.search_record_at (thread TEXT PRIMARY KEY, at INTEGER NOT NULL)");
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
  type Found = Omit<SearchHit, "at" | "snippet"> & { text: string };
  const find = db.query<Found, [string, number]>(
    // Newest first: bm25 ranking reads every match, which freezes desk on a common word.
    `SELECT thread, event AS eventId, rowid AS cursor, text
     FROM search.search_index
     WHERE search_index MATCH ? AND thread NOT IN (SELECT thread FROM search.search_hidden)
     ORDER BY rowid DESC LIMIT ?`,
  );
  type Facts = { type: string; at: string; sourceAt: string | null };
  const factsOf = db.query<Facts, [number]>("SELECT type, json_extract(raw, '$.at') AS at, json_extract(raw, '$.data.at') AS sourceAt FROM events WHERE cursor = ?");
  const saveRecordAt = db.query("INSERT INTO search.search_record_at (thread, at) VALUES (?, ?) ON CONFLICT (thread) DO UPDATE SET at = max(at, excluded.at)");
  const recordDateEvents = db.query<{ raw: string }, [number]>("SELECT raw FROM events WHERE type IN ('thread.created', 'import.complete') AND cursor <= ? ORDER BY cursor");
  // An event's clock string starts with 13 digits of milliseconds. Within one millisecond, the full string still orders them.
  const listTitles = db.query<TitleHit, []>(
    `SELECT t.id AS thread, t.title, coalesce(r.at, CAST(substr(t.updated_at, 1, 13) AS INTEGER)) AS at
     FROM threads t LEFT JOIN search.search_record_at r ON r.thread = t.id
     WHERE t.id NOT IN (SELECT thread FROM search.search_hidden) ORDER BY at DESC, t.updated_at DESC`,
  );

  // The same date the sidebar sorts a record by (web/store.ts): the source's
  // updatedAt, else createdAt, else the import's own time, raised by each
  // import.complete that is newer.
  function noteRecordDate(event: StoredEvent): void {
    if (event.type === "thread.created") {
      const { imported } = event.data as EventData["thread.created"];
      if (!imported) return;
      const sourceAt = sourceMsOf(imported.updatedAt ?? imported.createdAt);
      saveRecordAt.run(event.thread, Number.isNaN(sourceAt) ? msOf(event.at) : sourceAt);
      return;
    }
    if (event.type !== "import.complete") return;
    const sourceAt = sourceMsOf((event.data as EventData["import.complete"]).updatedAt);
    if (!Number.isNaN(sourceAt)) saveRecordAt.run(event.thread, sourceAt);
  }

  const indexedUpTo = readCursor.get()?.cursor ?? 0;
  if (!hasRecordDates && indexedUpTo > 0) {
    db.transaction(() => {
      for (const row of recordDateEvents.all(indexedUpTo)) noteRecordDate(JSON.parse(row.raw));
    })();
  }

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
            noteRecordDate(event);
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

  // An index made before titles had their own search holds renames too; only
  // messages are hits, since a rename has no message to scroll to.
  function withDate(hit: Omit<SearchHit, "at">): SearchHit | null {
    const facts = factsOf.get(hit.cursor);
    if (!facts || facts.type === "thread.renamed") return null;
    const sourceAt = sourceMsOf(facts.sourceAt);
    return { ...hit, at: Number.isNaN(sourceAt) ? msOf(facts.at) : sourceAt };
  }

  // Every title is read, as there is one row per chat, so a word can match
  // anywhere in it, as part of a word too, and in any script, which LIKE and
  // FTS5 tokens can't both give. A title that starts with the query ranks
  // first; otherwise the newest chat does, a record by its own date.
  function titles(query: string, limit: number, untitled: string[]): TitleHit[] {
    const words = wordsOf(query);
    if (words.length === 0) return [];
    const whole = words.join(" ");
    const starting: TitleHit[] = [];
    const containing: TitleHit[] = [];
    for (const row of listTitles.all()) {
      const lowered = row.title.toLowerCase();
      const isMatch = !untitled.includes(row.title) && words.every((word) => lowered.includes(word));
      if (!isMatch) continue;
      if (lowered.startsWith(whole)) starting.push(row);
      else containing.push(row);
      if (starting.length >= limit) break;
    }
    return [...starting, ...containing].slice(0, limit);
  }

  return {
    catchUp,
    search(query, limit) {
      const phrases = asPhrases(query);
      if (phrases === "") return [];
      const words = wordsOf(query);
      return find.all(phrases, limit).flatMap(({ text, ...hit }) => withDate({ ...hit, snippet: snippetOf(text, words) }) ?? []);
    },
    titles,
  };
}
