// Small helpers every reader uses: the same counting and limits, so a reader
// says only what is particular to its source.
import { readdir, stat } from "node:fs/promises";
import { MAX_CHAT_ITEMS, type ImportedChat, type ReadProblem } from "../form.ts";

// A source file is held in memory while it is read, so a huge one is refused
// with a problem instead of taking desk down with it.
export const MAX_SOURCE_BYTES = 256 * 1024 * 1024;

export function count(skipped: Record<string, number>, reason: string): void {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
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

export function toJson(value: unknown): string {
  return JSON.stringify(value ?? {});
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

export function limitItems(chat: ImportedChat): void {
  const over = chat.items.length - MAX_CHAT_ITEMS;
  if (over <= 0) return;
  chat.items.length = MAX_CHAT_ITEMS;
  chat.skipped["over the chat limit"] = over;
}
