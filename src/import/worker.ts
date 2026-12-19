// Runs one reader off desk's thread (docs/spec/import.md, decision 6). Parsing
// an export, scanning it for secrets and hashing it can take seconds, which
// would stall every chat. It posts one chat at a time, with at most WAITING
// posted that desk hasn't taken yet, so a slow write slows the reader instead
// of filling memory.
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { importHash, type ChatItem } from "./events.ts";
import { keyOf, planFor, type ImportRecord, type Plan } from "./existing.ts";
import { emptyTally, keepFile, type FileLimits, type FileStep, type FileTally } from "./files.ts";
import type { ChatReader, ImportedChat, ImportedItem, ReadProblem } from "./form.ts";
import { builtinReaders } from "./readers/index.ts";
import { scanSecrets, type SecretMode } from "./secrets.ts";
import type { Finding, PreparedChat } from "./write.ts";

// records: what earlier imports left, by key, so a chat read again comes with
// the hash of as many items as its record holds, and only the files of items
// that will be written are read. files.store: where copies go; absent in a
// check, which only measures them (files.ts). files.home and files.hidden come
// from desk's thread: a Worker sees the environment desk started with, not
// HOME as desk's thread has it now.
export type WorkerStart = { reader: string; path: string; secrets: SecretMode; records: Record<string, ImportRecord>; files: { store?: string; limits: FileLimits; home: string; hidden: string[] } };
// done carries how many problems the reader found in all, and the files tally.
export type FromWorker = { chat: PreparedChat } | { problem: ReadProblem } | { done: true; problems: number; files: FileTally } | { failed: string };
// Desk posts "next" each time it takes a chat.
const WAITING = 4;
// Only this many problems are posted; the rest are only counted, so a small
// file of bad lines can't flood desk's thread.
const PROBLEMS_POSTED = 100;
// One message keeps at most this many files, so a source can't make one
// import.message row too big for its slice (decision 6) or the caps on text.
const FILES_KEPT = 100;
const TOO_MANY_FILES = `files past the first ${FILES_KEPT} in a message`;

// What an event takes in desk.db besides its text, measured on the real
// schema: the row's ids, origin and clock, in its JSON and again in its
// columns, and its entries in the events indexes.
const PAGE = 4096;
const ROW_BYTES = 300;
const INDEX_BYTES = 400;

let credits = WAITING;
let wake = () => {};

self.onmessage = (event: MessageEvent<WorkerStart | "next">) => {
  if (event.data !== "next") return void run(event.data);
  credits++;
  wake();
};

async function run(start: WorkerStart): Promise<void> {
  const reader = builtinReaders.find((each) => each.id === start.reader);
  if (!reader) return post({ failed: `desk has no reader named ${start.reader}` });
  let problems = 0;
  try {
    const step: FileStep = { root: await fileRoot(reader, start.path), ...start.files, tally: emptyTally() };
    const seen = new Set<string>();
    for await (const found of reader.read(start.path, {})) {
      if ("problem" in found) {
        problems++;
        if (problems <= PROBLEMS_POSTED) post({ problem: found });
        continue;
      }
      while (credits === 0) await new Promise<void>((resolve) => (wake = resolve));
      credits--;
      post({ chat: await prepare(found, start, step, seen) });
    }
    post({ done: true, problems, files: step.tally });
  } catch (error) {
    post({ failed: error instanceof Error ? error.message : String(error) });
  }
}

function post(message: FromWorker): void {
  self.postMessage(message);
}

function withText(item: ImportedItem, change: (text: string) => string): ChatItem {
  if (item.kind === "call") return { ...item, input: change(item.input) };
  if (item.kind === "result") return { ...item, output: change(item.output) };
  // Files are added by keepFiles, once copied.
  const { files: _files, ...message } = item;
  const changed: ChatItem = { ...message, text: change(item.text) };
  if (item.thinking !== undefined) changed.thinking = change(item.thinking);
  return changed;
}

// The hash is over the replaced text in either mode (events.ts's importHash);
// in flag-only mode the text is written as it was, and its findings listed.
// seen: the keys prepared before in this pass.
async function prepare(chat: ImportedChat, start: WorkerStart, step: FileStep, seen: Set<string>): Promise<PreparedChat> {
  const findings: Finding[] = [];
  const replace = start.secrets === "replace";
  const scrub = (text: string, message?: number) => {
    const scanned = scanSecrets(text, "replace");
    for (const { kind, mask, replaced } of scanned.findings) findings.push({ message, kind, mask, replaced: replaced && replace });
    return scanned.text;
  };
  const scrubbed = chat.items.map((item, i) => withText(item, (text) => scrub(text, i)));
  const title = chat.title === undefined ? undefined : scrub(chat.title);
  const items = replace ? scrubbed : chat.items.map((item) => withText(item, (text) => text));
  const key = keyOf(chat.source, chat.id);
  const record = start.records[key];
  const prefixHash = record === undefined ? undefined : importHash(scrubbed, record.messages);
  const hash = importHash(scrubbed);
  const plan = planFor(record, { count: items.length, hash, prefixHash });
  // desk plans a key seen again against what this pass just wrote for it,
  // which start.records doesn't hold, so it may write every item.
  const from = seen.has(key) ? 0 : firstWritten(plan, items.length);
  seen.add(key);
  await keepFiles(chat, items, from, step);

  // The record's thread.created and import.complete, then one per item.
  let bytes = 2 * eventBytes(0);
  for (const item of items) bytes += eventBytes(Buffer.byteLength(JSON.stringify(item)));
  return { chat: { ...chat, title: replace ? title : chat.title, items }, label: title ?? chat.id, hash, prefixHash, findings, bytes };
}

// Files are read only from inside this folder: the reader's own, or the
// folder it reads (the one holding the file it is given).
async function fileRoot(reader: ChatReader, path: string): Promise<string> {
  if (reader.fileRoot) return reader.fileRoot(path);
  const isFile = (await stat(path).catch(() => undefined))?.isFile() === true;
  return isFile ? dirname(path) : path;
}

// The first item the writer will append. desk's thread plans again from the
// log as it then is; this plan only spares reading files nobody will name.
function firstWritten(plan: Plan, count: number): number {
  if (plan.kind === "same") return count;
  if (plan.kind === "grown" || plan.kind === "unfinished") return plan.from;
  return 0;
}

// Files past FILES_KEPT are counted in the chat's skipped, never read.
async function keepFiles(chat: ImportedChat, items: ChatItem[], from: number, step: FileStep): Promise<void> {
  for (let i = from; i < chat.items.length; i++) {
    const source = chat.items[i]!;
    const item = items[i]!;
    if (source.kind !== "message" || !source.files || item.kind !== "message") continue;
    const kept = [];
    for (const file of source.files.slice(0, FILES_KEPT)) kept.push(await keepFile(step, file));
    item.files = kept;
    const over = source.files.length - kept.length;
    if (over > 0) chat.skipped[TOO_MANY_FILES] = (chat.skipped[TOO_MANY_FILES] ?? 0) + over;
  }
}

// SQLite puts only whole rows on a page, so a row just over half a page takes
// one alone, and a longer row spills into overflow pages. Measured, this keeps
// the estimate above the real growth: 2 KB items grow desk.db by 4 KB each.
function eventBytes(textBytes: number): number {
  const row = textBytes + ROW_BYTES;
  const perPage = Math.floor(PAGE / row);
  const table = perPage > 0 ? PAGE / perPage : Math.ceil(row / PAGE) * PAGE;
  return table + INDEX_BYTES;
}
