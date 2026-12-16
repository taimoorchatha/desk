import type { Database } from "bun:sqlite";
import type { AppendInput, DeskEvent, EventData, PeerStart, StoredEvent, ThreadSummary } from "../types.ts";
import type { Migration } from "./db.ts";

export const coreMigrations: Migration[] = [
  {
    id: "core-001-events",
    sql: `
      CREATE TABLE events (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        origin TEXT NOT NULL,
        origin_seq INTEGER NOT NULL,
        thread TEXT NOT NULL,
        type TEXT NOT NULL,
        raw TEXT NOT NULL,
        UNIQUE (origin, origin_seq)
      );
      CREATE INDEX events_thread_cursor ON events (thread, cursor);
    `,
  },
  {
    id: "core-002-threads",
    sql: `
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        model TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    // Each message's clientId, so a client's retry finds the first copy without
    // scanning the thread (#10). Existing messages are filled in, first one wins.
    id: "core-003-client-ids",
    sql: `
      CREATE TABLE client_ids (
        thread TEXT NOT NULL,
        client_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        PRIMARY KEY (thread, client_id)
      );
      INSERT OR IGNORE INTO client_ids (thread, client_id, event_id)
        SELECT thread, json_extract(raw, '$.data.clientId'), id FROM events WHERE type = 'msg.user' ORDER BY cursor;
    `,
  },
  {
    // Packages find their own events by type, such as the messages waiting
    // for a chat, without reading the whole log.
    id: "core-004-events-type",
    sql: "CREATE INDEX events_type ON events (type, thread, cursor);",
  },
];

type EventRow = { cursor: number; raw: string };

function toStored(row: EventRow): StoredEvent {
  return { ...(JSON.parse(row.raw) as DeskEvent), cursor: row.cursor };
}

// Keeps the threads table in step with the log; runs inside the append's transaction.
function project(db: Database, event: DeskEvent): void {
  if (event.type === "thread.created") {
    const data = event.data as EventData["thread.created"];
    db.query("INSERT INTO threads (id, title, model, updated_at) VALUES (?, ?, ?, ?)").run(
      event.thread,
      data.title,
      data.model,
      event.at,
    );
    return;
  }
  if (event.type === "thread.renamed") {
    const data = event.data as EventData["thread.renamed"];
    db.query("UPDATE threads SET title = ? WHERE id = ?").run(data.title, event.thread);
  }
  db.query("UPDATE threads SET updated_at = ? WHERE id = ?").run(event.at, event.thread);
}

export function appendEvent(
  db: Database,
  node: string,
  clock: { tick(): string },
  input: AppendInput,
): StoredEvent {
  const append = db.transaction(() => {
    const last = db
      .query<{ seq: number }, [string]>("SELECT COALESCE(MAX(origin_seq), 0) AS seq FROM events WHERE origin = ?")
      .get(node);
    const event: DeskEvent = {
      id: Bun.randomUUIDv7(),
      origin: node,
      originSeq: last!.seq + 1,
      thread: input.thread,
      type: input.type,
      v: input.v ?? 1,
      at: clock.tick(),
      epoch: 0,
      data: input.data,
    };
    if (input.parent !== undefined) event.parent = input.parent;

    const inserted = db
      .query("INSERT INTO events (id, origin, origin_seq, thread, type, raw) VALUES (?, ?, ?, ?, ?, ?)")
      .run(event.id, event.origin, event.originSeq, event.thread, event.type, JSON.stringify(event));
    project(db, event);
    return { ...event, cursor: Number(inserted.lastInsertRowid) };
  });
  // IMMEDIATE takes the write lock before reading the max sequence, so a second
  // process waits on busy_timeout instead of computing the same originSeq.
  return append.immediate();
}

// Every table kept from the log, emptied and refolded in cursor order, so the
// log stays the truth (invariant 1). client_ids is written by the messages
// route rather than project(): it holds the owner's messages only, not those
// released from other chats, and the first message per clientId wins.
export function rebuildProjections(db: Database): void {
  const rebuild = db.transaction(() => {
    db.run("DELETE FROM threads");
    db.run("DELETE FROM client_ids");
    let page = eventsAfter(db, 0);
    while (page.length > 0) {
      for (const event of page) project(db, event);
      page = eventsAfter(db, page.at(-1)!.cursor);
    }
    db.run(`
      INSERT OR IGNORE INTO client_ids (thread, client_id, event_id)
        SELECT thread, json_extract(raw, '$.data.clientId'), id FROM events
        WHERE type = 'msg.user' AND json_extract(raw, '$.data.from') IS NULL ORDER BY cursor
    `);
  });
  rebuild.immediate();
}

export function eventsAfter(db: Database, cursor: number, limit = 500): StoredEvent[] {
  const rows = db
    .query<EventRow, [number, number]>("SELECT cursor, raw FROM events WHERE cursor > ? ORDER BY cursor LIMIT ?")
    .all(cursor, limit);
  return rows.map(toStored);
}

export function threadEvents(db: Database, thread: string): StoredEvent[] {
  const rows = db
    .query<EventRow, [string]>("SELECT cursor, raw FROM events WHERE thread = ? ORDER BY cursor")
    .all(thread);
  return rows.map(toStored);
}

// Events of the given types in log order: in one thread, or in every thread.
export function eventsOfTypes(db: Database, types: string[], thread?: string): StoredEvent[] {
  const marks = types.map(() => "?").join(", ");
  const inThread = thread === undefined ? "" : "AND thread = ?";
  const params = thread === undefined ? types : [...types, thread];
  const sql = `SELECT cursor, raw FROM events WHERE type IN (${marks}) ${inThread} ORDER BY cursor`;
  return db.query<EventRow, string[]>(sql).all(...params).map(toStored);
}

// Executions with no end, as a desk that died left them, oldest first.
export function openExecutions(db: Database): { thread: string; executionId: string; peer?: PeerStart }[] {
  const rows = db
    .query<{ thread: string; executionId: string; peer: string | null }, []>(
      `SELECT thread, json_extract(raw, '$.data.executionId') AS executionId, json_extract(raw, '$.data.peer') AS peer FROM events
       WHERE type = 'execution.started' AND json_extract(raw, '$.data.executionId') NOT IN
         (SELECT json_extract(raw, '$.data.executionId') FROM events WHERE type = 'execution.ended')
       ORDER BY cursor`,
    )
    .all();
  return rows.map(({ thread, executionId, peer }) => (peer === null ? { thread, executionId } : { thread, executionId, peer: JSON.parse(peer) }));
}

// The clock stamp of the last appended event, for seeding the clock at start-up.
// Only this node appends in M1, so the last event by cursor has the newest stamp.
export function newestAt(db: Database): string | null {
  const row = db
    .query<{ at: string }, []>("SELECT json_extract(raw, '$.at') AS at FROM events ORDER BY cursor DESC LIMIT 1")
    .get();
  return row?.at ?? null;
}

export function listThreads(db: Database): Omit<ThreadSummary, "running">[] {
  return db
    .query<Omit<ThreadSummary, "running">, []>(
      "SELECT id, title, model, updated_at AS updatedAt FROM threads ORDER BY updated_at DESC",
    )
    .all();
}
