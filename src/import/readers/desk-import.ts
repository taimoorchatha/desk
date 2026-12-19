// Reads a desk-import v1 file (docs/spec/import.md, decision 10): JSON Lines,
// optionally gzipped, one chat after another. It streams, so memory holds one
// line and one chat, and it opens only the file it is given: an attachment's
// path is recorded, never opened (the files step copies it, inside the folder).
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { checkLine, describeIssue, headerLine, MAX_CHAT_CHARS, MAX_CHAT_ITEMS, tidyFields, type ChatReader, type DeskImportLine } from "../form.ts";
import type { ImportedChat, ImportedItem, ReadOptions, ReadProblem } from "../form.ts";
import { addAttachment } from "../attachment.ts";
import { readLines } from "../lines.ts";

type OpenChat = {
  chat: ImportedChat;
  messages: Map<string, Extract<ImportedItem, { kind: "message" }>>;
  chars: number;
  full: boolean; // the chat limit was hit and reported; the rest is only counted
};

export const deskImportReader: ChatReader = {
  id: "desk-import",
  name: "desk-import file",
  confidence: "documented",
  find: () => undefined, // a file the owner names; there is no default place to look
  read: readDeskImport,
};

function parseJson(text: string | undefined): { json: unknown } | { problem: string } {
  if (text === undefined) return { problem: "line is over 16 MB" };
  try {
    return { json: JSON.parse(text) };
  } catch {
    return { problem: "line is not valid JSON" };
  }
}

function newChat(source: string, line: Extract<DeskImportLine, { type: "chat" }>): OpenChat {
  const chat: ImportedChat = {
    source,
    id: line.id,
    title: line.title,
    createdAt: line.created_at,
    updatedAt: line.updated_at,
    model: line.model,
    cwd: line.cwd,
    items: [],
    skipped: {},
  };
  return { chat, messages: new Map(), chars: 0, full: false };
}

const MAX_INPUT_DEPTH = 1000;

// JSON.parse copes with any depth, but JSON.stringify of one nested past about
// 27,000 levels stalls for tens of seconds and then throws, with no way to
// abort. So depth is counted first, with a stack of our own so this can't blow.
function isNestedTooDeep(input: unknown): boolean {
  const pending = [{ value: input, depth: 1 }];
  while (pending.length > 0) {
    const { value, depth } = pending.pop()!;
    if (typeof value !== "object" || value === null) continue;
    if (depth > MAX_INPUT_DEPTH) return true;
    for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
  }
  return false;
}

type BodyLine = Exclude<DeskImportLine, { type: "chat" }>;

function weigh(line: BodyLine, input: string): number {
  if (line.type === "message") return line.text.length + (line.thinking?.length ?? 0);
  if (line.type === "call") return line.name.length + input.length;
  if (line.type === "result") return line.output.length;
  return line.name.length + (line.base64 ?? line.path ?? "").length;
}

// Returns a problem to show in the dry run, or nothing when the line fitted.
function addToChat(open: OpenChat, line: BodyLine, folder: string): string | undefined {
  const overLimit = "over the chat limit";
  if (open.full) {
    open.chat.skipped[overLimit] = (open.chat.skipped[overLimit] ?? 0) + 1;
    return;
  }

  let input = "";
  if (line.type === "call") {
    if (isNestedTooDeep(line.input)) return `call ${line.id}: input is nested over ${MAX_INPUT_DEPTH} levels deep, so the call is left out`;
    input = JSON.stringify(line.input ?? {});
  }
  const chars = weigh(line, input);
  const tooMany = line.type !== "attachment" && open.chat.items.length >= MAX_CHAT_ITEMS;
  const tooBig = open.chars + chars > MAX_CHAT_CHARS;
  if (tooMany || tooBig) {
    open.full = true;
    open.chat.skipped[overLimit] = 1;
    return `chat ${open.chat.id} is over its limit of ${MAX_CHAT_ITEMS} items or ${MAX_CHAT_CHARS} characters; the rest of it is left out`;
  }
  open.chars += chars;

  if (line.type === "message") {
    const { role, text, thinking, at, id, model } = line;
    const item: Extract<ImportedItem, { kind: "message" }> = { kind: "message", role, text, thinking, at, id, model };
    open.chat.items.push(item);
    if (line.id) open.messages.set(line.id, item);
    return;
  }
  if (line.type === "call") {
    open.chat.items.push({ kind: "call", id: line.id, name: line.name, input, at: line.at });
    return;
  }
  if (line.type === "result") {
    const { call, status, output, at } = line;
    open.chat.items.push({ kind: "result", call, status, output, at });
    return;
  }

  return addAttachment(open.messages.get(line.message), line, folder);
}

async function* readDeskImport(path: string, options: ReadOptions): AsyncGenerator<ImportedChat | ReadProblem> {
  const problem = (text: string, line?: number): ReadProblem => (line === undefined ? { problem: text, file: path } : { problem: text, file: path, line });
  const folder = dirname(path);
  const seenChats = new Set<string>();
  let source: string | undefined;
  let open: OpenChat | undefined;
  let skippingChat = false;

  try {
    // A FIFO or /dev/zero would never end, so only a regular file is read.
    if (!(await stat(path)).isFile()) {
      yield problem("cannot read the file: it is not a regular file");
      return;
    }
    for await (const { n, text } of readLines(path, options.signal)) {
      if (options.signal?.aborted) return;
      if (text !== undefined && text.trim() === "") continue;

      const parsed = parseJson(text);
      if ("problem" in parsed) {
        yield problem(parsed.problem, n);
        if (source === undefined) return;
        continue;
      }

      const notes = tidyFields(parsed.json);
      if (notes.length > 0) yield problem(notes.join("; "), n);

      if (source === undefined) {
        const header = headerLine.safeParse(parsed.json);
        if (!header.success) {
          yield problem(`line 1 is not a desk-import v1 header (${describeIssue(header.error)})`, n);
          return;
        }
        source = header.data.source;
        continue;
      }

      const checked = checkLine(parsed.json);
      if ("problem" in checked) {
        if (!checked.chatRejected) {
          yield problem(checked.problem, n);
          continue;
        }
        // Its lines must not join the chat before it, so that one closes here.
        yield problem(`${checked.problem}; the chat and its lines are left out`, n);
        if (open) yield open.chat;
        open = undefined;
        skippingChat = true;
        continue;
      }
      if ("unknownType" in checked) {
        if (!open) {
          if (!skippingChat) yield problem("line comes before any chat line", n);
          continue;
        }
        open.chat.skipped["unknown line type"] = (open.chat.skipped["unknown line type"] ?? 0) + 1;
        continue;
      }

      const line = checked.line;
      if (line.type === "chat") {
        if (open) yield open.chat;
        open = undefined;
        skippingChat = seenChats.has(line.id);
        if (skippingChat) {
          yield problem(`chat id ${line.id} appears twice; the second one and its lines are left out`, n);
          continue;
        }
        seenChats.add(line.id);
        open = newChat(source, line);
        continue;
      }

      if (!open) {
        if (!skippingChat) yield problem("line comes before any chat line", n);
        continue;
      }
      if (line.chat !== open.chat.id) {
        yield problem(`line belongs to chat ${line.chat} but chat ${open.chat.id} is open; it is left out`, n);
        continue;
      }
      const trouble = addToChat(open, line, folder);
      if (trouble) yield problem(trouble, n);
    }
  } catch (err) {
    yield problem(`cannot read the file: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  if (options.signal?.aborted) return;
  if (open) yield open.chat;
}
