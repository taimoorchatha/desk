// Small helpers every reader uses: the same counting and limits, so a reader
// says only what is particular to its source.
import { readdir, stat } from "node:fs/promises";
import { MAX_CHAT_CHARS, MAX_CHAT_ITEMS, tidyChat, type ImportedChat, type ImportedItem, type ReadProblem } from "../form.ts";

// A source file is held in memory while it is read, so a huge one is refused
// with a problem instead of taking desk down with it.
export const MAX_SOURCE_BYTES = 256 * 1024 * 1024;

export function overUnpacked(file: string, line: number): ReadProblem {
  return { problem: `file is over ${MAX_SOURCE_BYTES / 1024 / 1024} MB once unpacked, so the rest of it is not read`, file, line };
}

export function count(skipped: Record<string, number>, reason: string): void {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
}

const PLAIN_NAME = /^[A-Za-z_]{1,40}$/;
const MAX_NAMED_REASONS = 50;

// A record, block or item type comes from the source, and `skipped` goes into
// import.complete, which every tab receives and the secret scan never reads. So a
// type is kept as the reason only when it is a short plain name and there are
// few such reasons already; anything else is counted under the fixed `fallback`.
export function countNamed(skipped: Record<string, number>, name: unknown, fallback: string, suffix = ""): void {
  const isPlain = typeof name === "string" && PLAIN_NAME.test(name);
  const reason = isPlain ? (suffix ? `${name} ${suffix}` : name) : fallback;
  const isNew = skipped[reason] === undefined;
  const hasRoom = Object.keys(skipped).length < MAX_NAMED_REASONS;
  count(skipped, isNew && !hasRoom ? fallback : reason);
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// The first line of the owner's first message makes a fair title when the source has none.
export function titleFrom(text: string | undefined): string | undefined {
  const line = text?.trim().split("\n")[0]?.trim();
  if (!line) return undefined;
  return line.length > 80 ? line.slice(0, 80) : line;
}

// A JSON number can lie far outside what Date holds (1e13 seconds, or 1e999), and toISOString throws there.
export function secondsToIso(seconds: unknown): string | undefined {
  if (typeof seconds !== "number") return undefined;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export const MAX_INPUT_DEPTH = 1000;

// JSON.parse copes with any depth, but JSON.stringify of one nested past about
// 27,000 levels stalls for tens of seconds and then throws, with no way to
// abort. So depth is counted first, with a stack of our own so this can't blow.
export function isNestedTooDeep(input: unknown): boolean {
  const pending = [{ value: input, depth: 1 }];
  while (pending.length > 0) {
    const { value, depth } = pending.pop()!;
    if (typeof value !== "object" || value === null) continue;
    if (depth > MAX_INPUT_DEPTH) return true;
    for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
  }
  return false;
}

// A too-deep value is replaced by a note, so the call or result keeps its place in the chat.
export function toJson(value: unknown): string {
  if (isNestedTooDeep(value)) return `{"omitted":"nested over ${MAX_INPUT_DEPTH} levels deep"}`;
  return JSON.stringify(value ?? {});
}

// One bad file (or row) fails alone and says which, instead of ending the whole read.
export async function* failAlone<T>(file: string, reading: AsyncGenerator<T | ReadProblem>): AsyncGenerator<T | ReadProblem> {
  try {
    yield* reading;
  } catch (err) {
    yield { problem: `cannot read the file: ${err instanceof Error ? err.message : String(err)}`, file };
  }
}

// The source's own folder listing, never following a symlink out of it.
export async function listFiles(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => `${folder}/${entry.name}`);
}

export async function listFolders(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => `${folder}/${entry.name}`);
}

export async function tooBig(path: string, limit = MAX_SOURCE_BYTES): Promise<ReadProblem | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info) return { problem: "cannot read the file", file: path };
  if (!info.isFile()) return { problem: "not a regular file", file: path };
  if (info.size > limit) return { problem: `file is over ${limit / 1024 / 1024} MB, so it is not read`, file: path };
  return undefined;
}

function charsOf(item: ImportedItem): number {
  if (item.kind === "call") return item.name.length + item.input.length;
  if (item.kind === "result") return item.output.length;
  const files = (item.files ?? []).map((file) => file.name.length + ("base64" in file.from ? file.from.base64.length : 0));
  return item.text.length + (item.thinking?.length ?? 0) + files.reduce((total, size) => total + size, 0);
}

// What every reader does last, before it yields a chat: one chat is held in memory
// whole, so it is cut at the item and character limits, as desk-import does.
export function finishChat(chat: ImportedChat): void {
  let kept = 0;
  let chars = 0;
  for (const item of chat.items) {
    chars += charsOf(item);
    if (kept >= MAX_CHAT_ITEMS || chars > MAX_CHAT_CHARS) break;
    kept++;
  }
  const over = chat.items.length - kept;
  if (over > 0) {
    chat.items.length = kept;
    chat.skipped["over the chat limit"] = over;
  }
  tidyChat(chat);
}
