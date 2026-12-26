// The common form every chat reader produces, and the desk-import file format
// (docs/spec/import.md, decision 10) that has the same shape on disk. A reader
// turns one source into ImportedChats; the writer, not the reader, makes events.
import { z } from "zod";

export type Env = Record<string, string | undefined>;

export type FileRef = {
  name: string;
  mime: string;
  from: { path: string } | { base64: string } | { missing: string };
};

export type ImportedItem =
  | { kind: "message"; role: "user" | "assistant" | "system"; text: string; thinking?: string; at?: string; id?: string; model?: string; files?: FileRef[] }
  | { kind: "call"; id: string; name: string; input: string; at?: string }
  | { kind: "result"; call: string; status: "completed" | "error"; output: string; at?: string };

export type ImportedChat = {
  source: string;
  id: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  model?: string;
  cwd?: string;
  parent?: string; // the id of the chat it sits under, in the same source
  agent?: string; // the agent it ran on, as text (src/import/agent.ts reads it)
  items: ImportedItem[];
  skipped: Record<string, number>;
};

// One chat is held in memory whole, and a small .gz can unzip to gigabytes, so
// a chat past either limit is cut off there (import.md, decision 10). Real chats
// sit far below: 1,500 chats of 494,000 messages average about 330 each.
export const MAX_CHAT_ITEMS = 100_000;
export const MAX_CHAT_CHARS = 64 * 1024 * 1024; // text, thinking, inputs, outputs and attachment data together

export type ReadProblem = { problem: string; file: string; line?: number };
export type Found = { path: string; count: number };
export type ReadOptions = { signal?: AbortSignal };

export type ChatReader = {
  id: string;
  name: string;
  confidence: "documented" | "inferred";
  find(home: string, env: Env): Found | undefined;
  read(path: string, options: ReadOptions): AsyncIterable<ImportedChat | ReadProblem>;
  // The folder a FileRef's path must really be inside (import.md, decision 8),
  // when not the folder `path` is, or holds. oh-my-pi keeps blobs beside its sessions.
  fileRoot?(path: string): Promise<string>;
};

// Date.parse would also take "1" or "March 2, 2026", and these strings go into
// the append-only log, where a wrong date can't be corrected later.
const isoFormat = z.union([z.iso.datetime({ offset: true, local: true }), z.iso.date()]);
const isoTime = z
  .string()
  .max(40)
  .refine((text) => isoFormat.safeParse(text).success, "not an ISO 8601 time");
const key = z.string().min(1).max(200);

// Unknown fields are stripped, as the format says: a newer exporter may add them.
export const headerLine = z.object({
  desk_import: z.literal(1, "this reader knows desk-import version 1"),
  source: z.string().min(1).max(100),
  exporter: z.string().max(200).optional(),
  exported_at: isoTime.optional(),
});

const lineSchemas = {
  chat: z.object({
    type: z.literal("chat"),
    // A file of several sources' chats, as `desk export` writes, names each one's.
    source: z.string().min(1).max(100).optional(),
    id: key,
    title: z.string().max(500).optional(),
    created_at: isoTime.optional(),
    updated_at: isoTime.optional(),
    model: z.string().max(200).optional(),
    cwd: z.string().max(4096).optional(),
    parent: key.optional(),
    agent: z.string().optional(),
  }),
  message: z.object({
    type: z.literal("message"),
    chat: key,
    id: key.optional(),
    role: z.enum(["user", "assistant", "system"]),
    at: isoTime.optional(),
    text: z.string(),
    thinking: z.string().optional(),
    model: z.string().max(200).optional(),
  }),
  call: z.object({
    type: z.literal("call"),
    chat: key,
    id: key,
    name: z.string().min(1).max(200),
    input: z.unknown().optional(),
    at: isoTime.optional(),
  }),
  result: z.object({
    type: z.literal("result"),
    chat: key,
    call: key,
    status: z.enum(["completed", "error"]),
    output: z.string(),
    at: isoTime.optional(),
  }),
  attachment: z
    .object({
      type: z.literal("attachment"),
      chat: key,
      message: key,
      name: z.string().min(1).max(500),
      mime: z.string().max(200).optional(),
      path: z.string().min(1).max(4096).optional(),
      base64: z.string().min(1).optional(),
    })
    .refine((line) => line.path !== undefined || line.base64 !== undefined, "needs a path or base64"),
  // A saved memory, which belongs to no chat (docs/spec/memory.md, decision
  // 12). The id is desk's own form, so importing the file again finds it, and
  // the text's own limits are the memory store's to check when it is saved.
  memory: z.object({
    type: z.literal("memory"),
    id: z.string().regex(/^mem-[0-9a-f]{6}$/, "not a desk memory id (mem- and 6 hex digits)"),
    text: z.string(),
    scope: z.union([z.literal("owner"), z.object({ folder: z.string().min(1).max(4096).startsWith("/", "a folder must be an absolute path") })]),
    saved_at: isoTime.optional(),
    // Who saved it on the desk it came from. Read by nobody here: an import is its own `by`.
    by: z.unknown().optional(),
  }),
};

export type DeskImportLine = z.infer<(typeof lineSchemas)[keyof typeof lineSchemas]>;

// An unknown type is not an error: the reader counts it and moves on.
// chatRejected: the line was a chat line, so the lines after it are not its to claim.
export type LineCheck = { line: DeskImportLine } | { unknownType: true } | { problem: string; chatRejected?: true };

export function checkLine(json: unknown): LineCheck {
  const isObject = typeof json === "object" && json !== null && !Array.isArray(json);
  if (!isObject) return { problem: "line is not a JSON object" };

  const type = (json as { type?: unknown }).type;
  if (typeof type !== "string") return { problem: "line has no type" };
  if (!Object.hasOwn(lineSchemas, type)) return { unknownType: true };

  const parsed = lineSchemas[type as keyof typeof lineSchemas].safeParse(json);
  if (parsed.success) return { line: parsed.data };
  const problem = describeIssue(parsed.error);
  return type === "chat" ? { problem, chatRejected: true } : { problem };
}

const TIME_FIELDS = ["created_at", "updated_at", "at", "exported_at", "saved_at"];
const CUT_AT: Record<string, number> = { title: 500, model: 200, cwd: 4096, exporter: 200, agent: 200 };

// The format sets no limit on titles and the like, and a time that is not ISO
// 8601 says little about the message that carries it. So a display field that
// is too long is cut and a bad time is left out; the line itself is kept.
// Changes the parsed line in place and returns what it did, for the dry run.
export function tidyFields(json: unknown): string[] {
  const isObject = typeof json === "object" && json !== null && !Array.isArray(json);
  if (!isObject) return [];
  const fields = json as Record<string, unknown>;
  const notes: string[] = [];

  // A chat's agent only decides what Continue offers first (#142), so one
  // that isn't text costs the chat nothing.
  const isAgentNotText = fields.type === "chat" && fields.agent !== undefined && typeof fields.agent !== "string";
  if (isAgentNotText) {
    delete fields.agent;
    notes.push("agent is not text, so it is left out");
  }
  for (const [field, limit] of Object.entries(CUT_AT)) {
    const value = fields[field];
    if (typeof value !== "string" || value.length <= limit) continue;
    fields[field] = value.slice(0, limit);
    notes.push(`${field} is cut to ${limit} characters`);
  }
  for (const field of TIME_FIELDS) {
    if (fields[field] === undefined || isoTime.safeParse(fields[field]).success) continue;
    delete fields[field];
    notes.push(`${field} is not an ISO 8601 time, so it is left out`);
  }
  return notes;
}

const cutTo = (text: string | undefined, limit: number) => (text !== undefined && text.length > limit ? text.slice(0, limit) : text);
const validTime = (time: string | undefined) => (time !== undefined && isoTime.safeParse(time).success ? time : undefined);
const MAX_KEY_CHARS = 200; // an item id or name, as `key` and the call schema allow

// The same limits as tidyFields, for a chat a reader built from a source it
// does not control: thread.created is append-only and goes to every tab.
export function tidyChat(chat: ImportedChat): void {
  chat.title = cutTo(chat.title, CUT_AT.title!);
  chat.model = cutTo(chat.model, CUT_AT.model!);
  chat.cwd = cutTo(chat.cwd, CUT_AT.cwd!);
  chat.agent = cutTo(chat.agent, CUT_AT.agent!);
  chat.createdAt = validTime(chat.createdAt);
  chat.updatedAt = validTime(chat.updatedAt);
  for (const item of chat.items) {
    item.at = validTime(item.at);
    if (item.kind === "message") {
      item.id = cutTo(item.id, MAX_KEY_CHARS);
      item.model = cutTo(item.model, CUT_AT.model!);
    } else if (item.kind === "call") {
      item.id = cutTo(item.id, MAX_KEY_CHARS)!;
      item.name = cutTo(item.name, MAX_KEY_CHARS)!;
    } else item.call = cutTo(item.call, MAX_KEY_CHARS)!;
  }
}

export function describeIssue(error: z.ZodError): string {
  const issue = error.issues[0]!;
  const where = issue.path.join(".");
  return where === "" ? issue.message : `${where}: ${issue.message}`;
}
