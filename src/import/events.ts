// A chat from another tool, as the events that record it (docs/spec/import.md,
// decision 3). Pure: the same chat gives the same events, so the writer can
// slice, resume and re-import without knowing which reader made it.
import { createHash } from "node:crypto";
import type { AppendInput, EventData } from "../types.ts";
import type { KeptFile } from "./files.ts";

// The part of form.ts's ImportedChat the events are made from, with each
// file as files.ts left it: with its sha256 once copied (decision 8).
export type ChatItem =
  | { kind: "message"; role: "user" | "assistant" | "system"; text: string; thinking?: string; at?: string; id?: string; model?: string; files?: KeptFile[] }
  | { kind: "call"; id: string; name: string; input: string; at?: string }
  | { kind: "result"; call: string; status: "completed" | "error"; output: string; at?: string };

export type ChatToImport = {
  source: string;
  id: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  model?: string;
  cwd?: string;
  parent?: string;
  agent?: string;
  items: ChatItem[];
  skipped: Record<string, number>;
};

type Message = EventData["import.message"];

// In UTF-16 code units (JavaScript's string length), which is what `cut` counts.
export const TEXT_CAP = 1024 * 1024;
export const CALL_CAP = 256 * 1024;

export function createdEvent(chat: ChatToImport, thread: string, batch: string): AppendInput {
  const { source, id, createdAt, updatedAt, cwd, agent } = chat;
  const data: EventData["thread.created"] = {
    title: chat.title ?? "Imported chat",
    model: chat.model ?? "unknown",
    // A record is never sent to a model, so its effort is never read.
    effort: "medium",
    system: "",
    tools: [],
    kind: "imported",
    // No endpoint has this id, so a record that reached a model would stop there.
    provider: "imported",
    imported: { source, id, batch, createdAt, updatedAt, cwd, agent, format: 1 },
  };
  return { thread, type: "thread.created", data };
}

// The chat's items from `from` on, then import.complete. A grown chat or an
// unfinished record goes on from the first item not yet written. In flag-only
// mode the items keep their secrets, so the writer passes the hash of the
// replaced items (see importHash).
export function messageEvents(chat: ChatToImport, thread: string, from = 0, hash = importHash(chat.items)): AppendInput[] {
  const events: AppendInput[] = chat.items.slice(from).map((item, index) => ({
    thread,
    type: "import.message",
    data: messageOf(item, from + index),
  }));
  const complete: EventData["import.complete"] = { messages: chat.items.length, hash };
  const updatedAt = chat.updatedAt ?? chat.items.findLast((item) => item.at !== undefined)?.at;
  if (updatedAt) complete.updatedAt = updatedAt;
  if (Object.keys(chat.skipped).length > 0) complete.skipped = chat.skipped;
  events.push({ thread, type: "import.complete", data: complete });
  return events;
}

function messageOf(item: ChatItem, i: number): Message {
  let cut = 0;
  const cap = (text: string, limit: number) => {
    if (text.length <= limit) return text;
    // An emoji is two code units; keeping only the first would store text that
    // isn't valid Unicode, which SQLite and strict JSON parsers then mangle.
    const lastKept = text.charCodeAt(limit - 1);
    const splitsPair = lastKept >= 0xd800 && lastKept <= 0xdbff;
    const end = splitsPair ? limit - 1 : limit;
    cut += text.length - end;
    return text.slice(0, end);
  };
  let message: Message;
  if (item.kind === "call") {
    message = { i, role: "call", text: cap(item.input, CALL_CAP), name: item.name, call: item.id, at: item.at };
  } else if (item.kind === "result") {
    message = { i, role: "result", text: cap(item.output, CALL_CAP), call: item.call, status: item.status, at: item.at };
  } else {
    message = { i, role: item.role, text: cap(item.text, TEXT_CAP), at: item.at, id: item.id, model: item.model };
    if (item.thinking !== undefined) message.thinking = cap(item.thinking, TEXT_CAP);
    if (item.files !== undefined) message.files = item.files;
  }
  if (cut > 0) message.cut = cut;
  return message;
}

function roleAndText(item: ChatItem): [string, string] {
  if (item.kind === "call") return ["call", item.input];
  if (item.kind === "result") return ["result", item.output];
  return [item.role, item.text];
}

// Over the first `count` items' roles and texts after secrets are replaced
// (secrets.ts's "replace" output, in either mode) and before the caps. A hash
// of the raw text would let anyone with desk.db test guesses for a replaced
// secret offline; scrubbing after the caps would miss a secret the cap splits.
// A re-read of the same chat hashes the same, and a grown chat is told from a
// changed one by hashing its first `messages` items.
export function importHash(items: ChatItem[], count = items.length): string {
  const hash = createHash("sha256");
  for (const item of items.slice(0, count)) hash.update(`${JSON.stringify(roleAndText(item))}\n`);
  return hash.digest("hex");
}
