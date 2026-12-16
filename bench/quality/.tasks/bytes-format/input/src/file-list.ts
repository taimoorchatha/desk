import { formatBytes, formatDate } from "./format.ts";
import { bySize } from "./sort.ts";
import type { FileEntry } from "./types.ts";

export function fileRows(entries: FileEntry[]): string[] {
  return bySize(entries).map((entry) => `${entry.name}  ${formatBytes(entry.bytes)}  ${formatDate(entry.modified)}`);
}
