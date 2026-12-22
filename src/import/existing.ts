// What earlier imports left in the log, by each chat's key (docs/spec/import.md,
// decision 5). Read once at the start of a job through the events_type index,
// so a chat read again is told apart: already here, grown, changed, or left
// unfinished by a cancel. Nothing outside the log holds import state.
import type { Database } from "bun:sqlite";

export type ImportRecord = {
  thread: string;
  messages: number; // what the last import.complete counted; 0 before the first
  hash?: string; // that import.complete's hash
  next: number; // the first item not yet written
  finished: boolean; // nothing was written after the last import.complete
  importedOn: string; // YYYY-MM-DD of that import.complete, or of the record's start
  parent?: string; // the newest import.parent's
};

// What the writer does with a chat it reads.
export type Plan =
  | { kind: "new" }
  | { kind: "same"; thread: string }
  | { kind: "grown" | "unfinished"; thread: string; from: number }
  | { kind: "changed"; since: string };

// What the reader's side worked out about a chat. prefixHash: the hash of its
// first `messages` items, for the record that had that many.
export type ReadChat = { count: number; hash: string; prefixHash?: string };

export function keyOf(source: string, id: string): string {
  return JSON.stringify([source, id]);
}

function dayOf(clockStamp: string): string {
  return new Date(Number(clockStamp.slice(0, 13))).toISOString().slice(0, 10);
}

type Created = { thread: string; source: string; id: string; at: string };
type Complete = { thread: string; cursor: number; messages: number; hash: string; at: string };

// A hidden record's key no longer counts, so importing it again makes a new
// record. When a key has several records (a chat that changed), the newest wins.
export function existingRecords(db: Database): Map<string, ImportRecord> {
  const created = db
    .query<Created, []>(
      `SELECT e.thread, json_extract(e.raw, '$.data.imported.source') AS source, json_extract(e.raw, '$.data.imported.id') AS id, json_extract(e.raw, '$.at') AS at
       FROM threads t JOIN events e ON e.type = 'thread.created' AND e.thread = t.id WHERE t.kind = 'imported' ORDER BY e.cursor`,
    )
    .all();
  const completes = new Map<string, Complete>();
  const completeSql = `SELECT thread, cursor, json_extract(raw, '$.data.messages') AS messages, json_extract(raw, '$.data.hash') AS hash, json_extract(raw, '$.at') AS at
    FROM events WHERE type = 'import.complete' ORDER BY cursor`;
  for (const row of db.query<Complete, []>(completeSql).all()) completes.set(row.thread, row);
  const hidden = new Map<string, boolean>();
  const hiddenSql = "SELECT thread, json_extract(raw, '$.data.hidden') AS hidden FROM events WHERE type = 'import.hidden' ORDER BY cursor";
  for (const row of db.query<{ thread: string; hidden: number }, []>(hiddenSql).all()) hidden.set(row.thread, row.hidden === 1);
  const parents = readParents(db);
  // One index lookup per record, rather than a scan of every imported message.
  const lastMessage = db.query<{ cursor: number; i: number }, [string]>(
    "SELECT cursor, json_extract(raw, '$.data.i') AS i FROM events WHERE type = 'import.message' AND thread = ? ORDER BY cursor DESC LIMIT 1",
  );

  const records = new Map<string, ImportRecord>();
  for (const row of created) {
    if (hidden.get(row.thread)) continue;
    const complete = completes.get(row.thread);
    const last = lastMessage.get(row.thread);
    const writtenAfter = last !== null && (complete === undefined || last.cursor > complete.cursor);
    const done = complete?.messages ?? 0;
    records.set(keyOf(row.source, row.id), {
      thread: row.thread,
      messages: done,
      hash: complete?.hash,
      next: writtenAfter ? last.i + 1 : done,
      finished: complete !== undefined && !writtenAfter,
      importedOn: dayOf(complete?.at ?? row.at),
      parent: parents.get(row.thread),
    });
  }
  return records;
}

// Each record's newest import.parent: the source id of the chat it sits under.
export function readParents(db: Database): Map<string, string | undefined> {
  const parents = new Map<string, string | undefined>();
  const sql = "SELECT thread, json_extract(raw, '$.data.parent') AS parent FROM events WHERE type = 'import.parent' ORDER BY cursor";
  for (const row of db.query<{ thread: string; parent: string | null }, []>(sql).all()) parents.set(row.thread, row.parent ?? undefined);
  return parents;
}

// Grown: the source has more items and its first `messages` hash the same.
// Changed: anything else that differs, e.g. the tool compacted the chat.
export function planFor(record: ImportRecord | undefined, read: ReadChat): Plan {
  if (!record) return { kind: "new" };
  // A record cut off before its first import.complete has no hash to check.
  const startMatches = record.hash === undefined || read.prefixHash === record.hash;
  const lostItems = read.count < record.next;
  if (!startMatches || lostItems) return { kind: "changed", since: record.importedOn };
  if (!record.finished) return { kind: "unfinished", thread: record.thread, from: record.next };
  if (read.count === record.messages) return { kind: "same", thread: record.thread };
  return { kind: "grown", thread: record.thread, from: record.messages };
}
