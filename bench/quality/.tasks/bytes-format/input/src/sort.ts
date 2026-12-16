import type { FileEntry } from "./types.ts";

// Biggest first; ties keep name order, so the list doesn't jump about between refreshes.
export function bySize(entries: FileEntry[]): FileEntry[] {
  return [...entries].sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
}
