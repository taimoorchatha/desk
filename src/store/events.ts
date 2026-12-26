import type { Database } from "bun:sqlite";
import type { AppendInput, ChildOf, DeskEvent, EventData, PeerStart, PermMode, PermState, StoredEvent, ThreadSummary, Usage } from "../types.ts";
import type { Migration } from "./db.ts";
import { projectLineage } from "./lineage.ts";
import { billedCall } from "./billed.ts";
import { projectUsage, usageMigration } from "./usage.ts";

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
  {
    // Each chat's permission mode and YOLO session (docs/spec/yolo.md), so
    // asks read one row per call instead of folding the thread.
    id: "core-005-perm-modes",
    sql: `
      CREATE TABLE perm_modes (
        thread TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        pinned INTEGER NOT NULL,
        cap INTEGER NOT NULL,
        spent INTEGER NOT NULL
      );
    `,
  },
  {
    // The folder each chat works in now (docs/spec/workspace-change.md), so
    // the reply loop reads one row per step. No thread could move before
    // this, so each existing thread's folder is the one it was created in.
    id: "core-006-thread-workspace",
    sql: `
      ALTER TABLE threads ADD COLUMN workspace TEXT;
      UPDATE threads SET workspace = (
        SELECT json_extract(raw, '$.data.workspace') FROM events WHERE type = 'thread.created' AND thread = threads.id
      );
    `,
  },
  {
    // Whether the owner archived a thread, so the list reads it from the row.
    // No thread could be archived before this.
    id: "core-007-thread-archived",
    sql: "ALTER TABLE threads ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;",
  },
  {
    // Each thread's chat and, for a branch, where it forked
    // (docs/spec/branches.md), so the routes find a chat's threads by row.
    // No thread was a branch before this, so each is its own chat.
    id: "core-008-branches",
    sql: `
      ALTER TABLE threads ADD COLUMN chat TEXT;
      ALTER TABLE threads ADD COLUMN branch_from TEXT;
      ALTER TABLE threads ADD COLUMN branch_after TEXT;
      ALTER TABLE threads ADD COLUMN kind TEXT;
      UPDATE threads SET chat = id;
      CREATE INDEX threads_chat ON threads (chat);
    `,
  },
  usageMigration,
  {
    // Where each thread sits among chats under chats (docs/spec/child-chats.md),
    // so the list nests and the limits count without reading events. No thread
    // had a parent before this, so each is at depth 0 in its own chat's family.
    id: "core-010-children",
    sql: `
      ALTER TABLE threads ADD COLUMN parent TEXT;
      ALTER TABLE threads ADD COLUMN parent_by TEXT;
      ALTER TABLE threads ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE threads ADD COLUMN root TEXT;
      UPDATE threads SET root = chat;
      CREATE INDEX threads_parent ON threads (parent);
    `,
  },
  {
    // How many images each chat's tool results hold (docs/spec/browser.md), so
    // the per-chat cap reads one row. Keyed by the chat, not the thread: a
    // branch's requests carry its chat's images too. No result held one before.
    // core-010 is child chats' (docs/spec/child-chats.md).
    id: "core-011-thread-images",
    sql: "CREATE TABLE thread_images (chat TEXT PRIMARY KEY, count INTEGER NOT NULL);",
  },
  {
    // The log without its cold events, so a replay that skips them reads only
    // the rest: past 494,000 imported messages, a scan of the whole table
    // stalled for over a second (docs/spec/import.md, decision 6). SQLite
    // uses it only for a query whose condition is this one's text, which
    // eventsAfter writes from COLD_TYPES; a change to that list needs a new
    // migration that makes this index again.
    id: "core-012-warm-events",
    sql: "CREATE INDEX events_warm ON events (cursor) WHERE type NOT IN ('import.message');",
  },
  {
    // What a YOLO session's cap counts: tokens, or an agent chat's turns,
    // since an agent reports no tokens (docs/spec/acp.md, decision 4).
    id: "core-013-perm-mode-unit",
    sql: "ALTER TABLE perm_modes ADD COLUMN unit TEXT NOT NULL DEFAULT 'tokens';",
  },
  {
    // Where each pinned chat sits in the list's Pinned section; NULL is not
    // pinned. No chat could be pinned before this.
    id: "core-014-thread-pinned",
    sql: "ALTER TABLE threads ADD COLUMN pin_order REAL;",
  },
  {
    // The chats that continue each imported record (docs/spec/import.md,
    // decision 4), so continuing one in place finds its chat without
    // reading every chat's thread.created inside the write transaction
    // (invariant 5). SQLite uses it only for a query that names this
    // expression and `type = 'thread.created'`, as src/import/continue.ts's do.
    id: "core-015-continues-record",
    sql: "CREATE INDEX events_continues ON events (json_extract(raw, '$.data.continues.record')) WHERE type = 'thread.created';",
  },
];

// Types the live socket never sends: a browser loads them from a route as
// it needs them (docs/spec/import.md, decision 6).
export const COLD_TYPES = ["import.message"];

type EventRow = { cursor: number; raw: string };

function toStored(row: EventRow): StoredEvent {
  return { ...(JSON.parse(row.raw) as DeskEvent), cursor: row.cursor };
}

// M5a's rule: input, output and cache writes in full, cache reads at a tenth,
// rounded up so a cap errs on the side of stopping early.
export function countedTokens(usage: Usage): number {
  return usage.input + usage.output + usage.cacheWrite + Math.ceil(usage.cacheRead / 10);
}

export function threadMode(db: Database, thread: string): PermState {
  const row = db
    .query<{ mode: PermMode; pinned: number; cap: number; spent: number; unit: string }, [string]>(
      "SELECT mode, pinned, cap, spent, unit FROM perm_modes WHERE thread = ?",
    )
    .get(thread);
  if (!row) return { mode: "default", pinned: false, cap: 0, spent: 0 };
  const { unit, ...rest } = row;
  return { ...rest, pinned: row.pinned === 1, ...(unit === "turns" ? { unit: "turns" as const } : {}) };
}

// A YOLO session starts when YOLO turns on from default; switching between
// the YOLO modes, or pinning, keeps its cap and count. Threads have no parent
// yet, so each chat is its own root and spends from its own row.
function projectMode(db: Database, event: DeskEvent): void {
  if (event.type === "perm.mode_changed") {
    const data = event.data as EventData["perm.mode_changed"];
    const startsSession = threadMode(db, event.thread).mode === "default" && data.mode !== "default";
    db.query(
      `INSERT INTO perm_modes (thread, mode, pinned, cap, spent) VALUES (?, ?, ?, 0, 0)
       ON CONFLICT (thread) DO UPDATE SET mode = excluded.mode, pinned = excluded.pinned`,
    ).run(event.thread, data.mode, data.pinned ? 1 : 0);
    if (startsSession) {
      const unit = data.capTurns !== undefined ? "turns" : "tokens";
      db.query("UPDATE perm_modes SET cap = ?, spent = 0, unit = ? WHERE thread = ?").run(data.capTurns ?? data.capTokens ?? 0, unit, event.thread);
    }
    return;
  }
  // An agent chat's session counts its turns, each one execution.
  if (event.type === "execution.ended") {
    db.query("UPDATE perm_modes SET spent = spent + 1 WHERE thread = ? AND mode != 'default' AND unit = 'turns'").run(event.thread);
    return;
  }
  // A summary desk writes beside the chat spends from the cap as a reply does.
  const call = billedCall(event);
  if (call) {
    const tokens = countedTokens(call.usage);
    db.query("UPDATE perm_modes SET spent = spent + ? WHERE thread = ? AND mode != 'default' AND unit = 'tokens'").run(tokens, event.thread);
  }
}

function projectImages(db: Database, event: DeskEvent): void {
  if (event.type !== "tool.ended") return;
  const images = (event.data as EventData["tool.ended"]).images?.length ?? 0;
  if (images === 0) return;
  db.query(
    `INSERT INTO thread_images (chat, count) SELECT chat, ? FROM threads WHERE id = ?
     ON CONFLICT (chat) DO UPDATE SET count = count + excluded.count`,
  ).run(images, event.thread);
}

// The images the thread's chat has kept in tool results, across its branches.
export function chatImages(db: Database, thread: string): number {
  const sql = "SELECT count FROM thread_images WHERE chat = (SELECT chat FROM threads WHERE id = ?)";
  return db.query<{ count: number }, [string]>(sql).get(thread)?.count ?? 0;
}

// Keeps the threads table in step with the log; runs inside the append's transaction.
function project(db: Database, event: DeskEvent): void {
  projectMode(db, event);
  projectUsage(db, event);
  projectImages(db, event);
  if (event.type === "thread.created") {
    const data = event.data as EventData["thread.created"];
    const { branch } = data;
    const sql = "INSERT INTO threads (id, title, model, updated_at, workspace, chat, branch_from, branch_after, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";
    db.query(sql).run(
      event.thread,
      data.title,
      data.model,
      event.at,
      data.workspace ?? null,
      branch?.chat ?? event.thread,
      branch?.from ?? null,
      branch?.after ?? null,
      data.kind ?? null,
    );
    projectLineage(db, event.thread, data);
    return;
  }
  if (event.type === "thread.workspace_changed") {
    const data = event.data as EventData["thread.workspace_changed"];
    db.query("UPDATE threads SET workspace = ? WHERE id = ?").run(data.workspace, event.thread);
  }
  if (event.type === "thread.renamed") {
    const data = event.data as EventData["thread.renamed"];
    db.query("UPDATE threads SET title = ? WHERE id = ?").run(data.title, event.thread);
  }
  if (event.type === "thread.archived") {
    const data = event.data as EventData["thread.archived"];
    db.query("UPDATE threads SET archived = ? WHERE id = ?").run(data.archived ? 1 : 0, event.thread);
  }
  if (event.type === "thread.pinned") {
    projectPin(db, event);
    // Pinning is not activity: the chat keeps its place among the rest, for when it is unpinned.
    return;
  }
  db.query("UPDATE threads SET updated_at = ? WHERE id = ?").run(event.at, event.thread);
}

function projectPin(db: Database, event: DeskEvent): void {
  const data = event.data as EventData["thread.pinned"];
  if (!data.pinned) {
    db.query("UPDATE threads SET pin_order = NULL WHERE id = ?").run(event.thread);
    return;
  }
  db.query("UPDATE threads SET pin_order = ? WHERE id = ?").run(data.order, event.thread);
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
    db.run("DELETE FROM perm_modes");
    db.run("DELETE FROM usage_daily");
    db.run("DELETE FROM thread_images");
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

// skip: types left out, such as COLD_TYPES. The limit counts only the
// events returned. The types are written into the SQL as quoted text rather
// than bound, because only then can SQLite use events_warm for COLD_TYPES.
export function eventsAfter(db: Database, cursor: number, limit = 500, skip: readonly string[] = []): StoredEvent[] {
  const quoted = skip.map((type) => `'${type.replaceAll("'", "''")}'`).join(", ");
  const notSkipped = skip.length === 0 ? "" : `AND type NOT IN (${quoted})`;
  const sql = `SELECT cursor, raw FROM events WHERE cursor > ? ${notSkipped} ORDER BY cursor LIMIT ?`;
  return db.query<EventRow, [number, number]>(sql).all(cursor, limit).map(toStored);
}

// The cursor of the last event in the log, or 0 in an empty log.
export function newestCursor(db: Database): number {
  return db.query<{ cursor: number | null }, []>("SELECT MAX(cursor) AS cursor FROM events").get()?.cursor ?? 0;
}

export function threadEvents(db: Database, thread: string): StoredEvent[] {
  const rows = db
    .query<EventRow, [string]>("SELECT cursor, raw FROM events WHERE thread = ? ORDER BY cursor")
    .all(thread);
  return rows.map(toStored);
}

// The side questions' first questions that quote part of `event` (BtwQuote), in log order.
export function quotesOf(db: Database, event: string): StoredEvent[] {
  const sql = "SELECT cursor, raw FROM events WHERE type = 'msg.user' AND json_extract(raw, '$.data.quote.event') = ? ORDER BY cursor";
  return db.query<EventRow, [string]>(sql).all(event).map(toStored);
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
  type Row = { id: string; title: string; model: string; updatedAt: string; workspace: string | null; archived: number; pinOrder: number | null };
  type Branch = { chat: string; branchFrom: string | null; branchAfter: string | null; kind: "chat" | "btw" | null };
  type Child = { parent: string | null; childBy: ChildOf["by"] | null; depth: number };
  const columns = "id, title, model, updated_at AS updatedAt, workspace, archived, pin_order AS pinOrder, chat, branch_from AS branchFrom, branch_after AS branchAfter, kind, parent, parent_by AS childBy, depth";
  const sql = `SELECT ${columns} FROM threads ORDER BY updated_at DESC`;
  // A thread from before M2 has no folder, and its summary no workspace key;
  // only an archived thread's summary has the archived key, and only a
  // branch's the keys of where it forked, and only a child's its parent's.
  return db.query<Row & Branch & Child, []>(sql).all().map(({ workspace, archived, pinOrder, chat, branchFrom, branchAfter, kind, parent, childBy, depth, ...row }) => {
    const summary: Omit<ThreadSummary, "running"> = row;
    if (workspace !== null) summary.workspace = workspace;
    if (archived === 1) summary.archived = true;
    if (pinOrder !== null) summary.pinOrder = pinOrder;
    if (branchFrom !== null) Object.assign(summary, { chat, branchFrom, branchAfter });
    if (kind !== null) summary.kind = kind;
    if (parent !== null) Object.assign(summary, { parent, childBy, depth });
    return summary;
  });
}

// The folder a thread works in now: one row, read before every step.
export function threadWorkspace(db: Database, thread: string): string | undefined {
  const row = db.query<{ workspace: string | null }, [string]>("SELECT workspace FROM threads WHERE id = ?").get(thread);
  return row?.workspace ?? undefined;
}
