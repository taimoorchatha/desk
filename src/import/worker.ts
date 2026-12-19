// Runs one reader off desk's thread (docs/spec/import.md, decision 6). Parsing
// an export, scanning it for secrets and hashing it can take seconds, which
// would stall every chat. It posts one chat at a time, with at most WAITING
// posted that desk hasn't taken yet, so a slow write slows the reader instead
// of filling memory.
import { importHash, type ChatItem } from "./events.ts";
import { keyOf } from "./existing.ts";
import type { ChatReader, ImportedChat, ImportedItem, ReadProblem } from "./form.ts";
import { deskImportReader } from "./readers/desk-import.ts";
import { scanSecrets, type SecretMode } from "./secrets.ts";
import type { Finding, PreparedChat } from "./write.ts";

// known: how many items each existing record holds, by key, so a chat read
// again comes with the hash of that many of its items (existing.ts's planFor).
export type WorkerStart = { reader: string; path: string; secrets: SecretMode; known: Record<string, number> };
// done carries how many problems the reader found in all.
export type FromWorker = { chat: PreparedChat } | { problem: ReadProblem } | { done: true; problems: number } | { failed: string };
// Desk posts "next" each time it takes a chat.
const WAITING = 4;
// Only this many problems are posted; the rest are only counted, so a small
// file of bad lines can't flood desk's thread.
const PROBLEMS_POSTED = 100;

// builtinReaders (readers/index.ts) replaces this list once the readers land.
const readers: ChatReader[] = [deskImportReader];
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
  const reader = readers.find((each) => each.id === start.reader);
  if (!reader) return post({ failed: `desk has no reader named ${start.reader}` });
  let problems = 0;
  try {
    for await (const found of reader.read(start.path, {})) {
      if ("problem" in found) {
        problems++;
        if (problems <= PROBLEMS_POSTED) post({ problem: found });
        continue;
      }
      while (credits === 0) await new Promise<void>((resolve) => (wake = resolve));
      credits--;
      post({ chat: prepare(found, start) });
    }
    post({ done: true, problems });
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
  // Files wait for the files step (decision 8), which copies them first.
  const { files: _files, ...message } = item;
  const changed: ChatItem = { ...message, text: change(item.text) };
  if (item.thinking !== undefined) changed.thinking = change(item.thinking);
  return changed;
}

// The hash is over the replaced text in either mode (events.ts's importHash);
// in flag-only mode the text is written as it was, and its findings listed.
function prepare(chat: ImportedChat, start: WorkerStart): PreparedChat {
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
  const known = start.known[keyOf(chat.source, chat.id)];
  const prefixHash = known === undefined ? undefined : importHash(scrubbed, known);

  // The record's thread.created and import.complete, then one per item.
  let bytes = 2 * eventBytes(0);
  for (const item of items) bytes += eventBytes(Buffer.byteLength(JSON.stringify(item)));
  return { chat: { ...chat, title: replace ? title : chat.title, items }, label: title ?? chat.id, hash: importHash(scrubbed), prefixHash, findings, bytes };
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
