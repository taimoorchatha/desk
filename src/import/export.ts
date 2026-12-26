// `desk export` (docs/spec/import.md, decision 10, "desk to desk"): each
// chat's main line as desk-import v1 lines, which another desk, or any tool,
// can import. Branches, checkpoints, permissions and usage don't travel. With
// --memories or --all, the saved memories go too (docs/spec/memory.md,
// decision 12). It only reads desk.db, so it is safe while desk runs.
import { closeSync, existsSync, openSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import packageJson from "../../package.json";
import { agentName } from "../agents/names.ts";
import type { ExportArgs } from "../cli/args.ts";
import { replyCalls, replyText, replyThinking } from "../llm/content.ts";
import { exportableMemories } from "../memory/transfer.ts";
import { openDb } from "../store/db.ts";
import { threadEvents } from "../store/events.ts";
import type { EventData, StoredEvent } from "../types.ts";
import type { Io } from "./cli.ts";
import { existingRecords, keyOf } from "./existing.ts";

type ThreadRow = { id: string; title: string; updatedAt: string; workspace: string | null; branchFrom: string | null };
type Line = Record<string, unknown>;

const consoleIo: Io = { out: (text) => console.log(text), err: (text) => console.error(text) };

// An event's `at` is a clock stamp that starts with Unix milliseconds.
function isoOf(stamp: string): string {
  return new Date(Number(stamp.slice(0, 13))).toISOString();
}

// A record's import.message as the line it was read from.
function recordLine(chat: string, data: EventData["import.message"]): Line {
  const { role, text, at } = data;
  if (role === "call") {
    // The input was kept as its JSON text; a cut one is no longer JSON, so it stays text.
    let input: unknown = text;
    try {
      input = JSON.parse(text);
    } catch {}
    return { type: "call", chat, id: data.call, name: data.name, input, at };
  }
  if (role === "result") return { type: "result", chat, call: data.call, status: data.status, output: text, at };
  return { type: "message", chat, id: data.id, role, at, text, thinking: data.thinking, model: data.model };
}

// One of desk's own events as the lines it makes: none, one, or a reply and its calls.
function deskLines(chat: string, event: StoredEvent): Line[] {
  const at = isoOf(event.at);
  if (event.type === "msg.user") {
    const { text } = event.data as EventData["msg.user"];
    return [{ type: "message", chat, id: event.id, role: "user", at, text }];
  }
  if (event.type === "msg.system") {
    const { text, shown } = event.data as EventData["msg.system"];
    return shown ? [{ type: "message", chat, id: event.id, role: "system", at, text }] : [];
  }
  if (event.type === "tool.ended") {
    const { callId, status, output } = event.data as EventData["tool.ended"];
    return [{ type: "result", chat, call: callId, status: status === "completed" ? "completed" : "error", output, at }];
  }
  if (event.type !== "msg.assistant") return [];
  const { content, model } = event.data as EventData["msg.assistant"];
  const text = replyText(content, "\n");
  const thinking = replyThinking(content, "\n");
  const lines: Line[] = [];
  if (text !== "" || thinking !== "") lines.push({ type: "message", chat, id: event.id, role: "assistant", at, model, text, thinking: thinking || undefined });
  for (const call of replyCalls(content)) lines.push({ type: "call", chat, id: call.id, name: call.name, input: call.input, at });
  return lines;
}

// A chat's lines, its chat line first, and whether desk lists it: an undone
// record, or one no import.complete closed, is not listed.
type ChatLines = { lines: Line[]; empty: boolean; listed: boolean };

// A record keeps its own source and id, so a second desk dedupes it with the
// first. id: the one to write, which differs only for an older copy.
function recordLines(row: ThreadRow, events: StoredEvent[], id: string): ChatLines {
  const created = events[0]!.data as EventData["thread.created"];
  const { source, createdAt, updatedAt, cwd, agent } = created.imported!;
  const body: Line[] = [];
  let hidden = false;
  let complete = false;
  let parent: string | undefined;
  for (const event of events) {
    if (event.type === "import.hidden") hidden = (event.data as EventData["import.hidden"]).hidden;
    if (event.type === "import.parent") parent = (event.data as EventData["import.parent"]).parent;
    if (event.type === "import.complete") complete = true;
    if (event.type === "import.message") body.push(recordLine(id, event.data as EventData["import.message"]));
  }
  const chat = { type: "chat", source, id, title: row.title, created_at: createdAt, updated_at: updatedAt, model: created.model, cwd, parent, agent };
  return { lines: [chat, ...body], empty: body.length === 0, listed: complete && !hidden };
}

function deskChatLines(row: ThreadRow, events: StoredEvent[]): ChatLines {
  const created = events[0]!.data as EventData["thread.created"];
  const workspace = row.workspace ?? undefined;
  // A chat on an agent is pinned to it as its provider, so another desk can continue it there.
  const isOnAgent = agentName(created.provider) !== undefined;
  const hasNamedAgent = isOnAgent && created.namedAgent !== undefined;
  const plainAgent = isOnAgent ? created.provider : undefined;
  const agent = hasNamedAgent ? `${created.provider}:${created.namedAgent}` : plainAgent;
  const chat = { type: "chat", id: row.id, title: row.title, created_at: isoOf(events[0]!.at), updated_at: isoOf(row.updatedAt), model: created.model, cwd: workspace, parent: created.parent?.thread, agent };
  const body = events.flatMap((event) => deskLines(row.id, event));
  return { lines: [chat, ...body], empty: body.length === 0, listed: true };
}

export function runExport(args: ExportArgs, home: string, io: Io = consoleIo): number {
  const file = join(home, "desk.db");
  if (!existsSync(file)) {
    io.err(`desk: desk has no chats in ${home}`);
    return 1;
  }
  const db = openDb(file);
  try {
    const columns = "id, title, updated_at AS updatedAt, workspace, branch_from AS branchFrom";
    let rows: ThreadRow[];
    if (args.all) rows = db.query<ThreadRow, []>(`SELECT ${columns} FROM threads WHERE branch_from IS NULL ORDER BY rowid`).all();
    else {
      rows = [];
      const one = db.query<ThreadRow, [string]>(`SELECT ${columns} FROM threads WHERE id = ?`);
      for (const id of args.chats) {
        const row = one.get(id);
        if (!row) {
          io.err(`desk: desk has no chat ${id}`);
          return 1;
        }
        if (row.branchFrom !== null) {
          io.err(`desk: ${id} is a branch, and branches don't travel; export its chat`);
          return 1;
        }
        rows.push(row);
      }
    }

    // A file of chats is as private as desk.db, and an existing one is never overwritten.
    const outPath = args.out === undefined ? undefined : resolve(args.out);
    if (outPath !== undefined && existsSync(outPath)) {
      io.err(`desk: ${outPath} already exists; give another --out`);
      return 1;
    }
    const out = outPath === undefined ? undefined : openSync(outPath, "wx", 0o600);
    const write = (line: Line) => {
      const text = JSON.stringify(line);
      if (out === undefined) io.out(text);
      else writeSync(out, `${text}\n`);
    };
    try {
      write({ desk_import: 1, source: "desk", exporter: `desk ${packageJson.version}`, exported_at: new Date().toISOString() });
      let exported = 0;
      const current = existingRecords(db);
      const keysWritten = new Set<string>();
      for (const row of rows) {
        const events = threadEvents(db, row.id);
        const imported = (events[0]!.data as EventData["thread.created"]).imported;
        if (imported === undefined) {
          const { lines, empty } = deskChatLines(row, events);
          if (args.all === true && empty) continue;
          for (const line of lines) write(line);
          exported++;
          continue;
        }
        // A changed chat leaves its older record beside the new one, under
        // one key, and a second desk keeps only the first chat of a key. So
        // only the record desk treats as current keeps the id, and so still
        // dedupes with its source; any other copy gets an id of its own.
        const key = keyOf(imported.source, imported.id);
        const ownsKey = (current.get(key)?.thread ?? row.id) === row.id && !keysWritten.has(key);
        const id = ownsKey ? imported.id : `${imported.id.slice(0, 160)}~${row.id}`;
        const { lines, empty, listed } = recordLines(row, events, id);
        // --all leaves out what desk doesn't show, and chats with nothing in them.
        const leftOut = args.all === true && (empty || !listed);
        if (leftOut) continue;
        if (ownsKey) keysWritten.add(key);
        for (const line of lines) write(line);
        exported++;
      }
      let memories = 0;
      if (args.all === true || args.memories === true) {
        for (const { id, text, scope, savedAt, by } of exportableMemories(db)) {
          write({ type: "memory", id, text, scope, saved_at: isoOf(savedAt), by });
          memories++;
        }
      }
      const chatsText = `${exported} chat${exported === 1 ? "" : "s"}`;
      const namesMemories = args.memories === true || memories > 0;
      const memoriesText = namesMemories ? ` and ${memories} ${memories === 1 ? "memory" : "memories"}` : "";
      if (outPath !== undefined) io.out(`Exported ${chatsText}${memoriesText} to ${outPath}`);
    } finally {
      if (out !== undefined) closeSync(out);
    }
    return 0;
  } finally {
    db.close();
  }
}
