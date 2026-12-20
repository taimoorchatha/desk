// Saved memories, kept as events in the system thread `memory` and folded on
// read (docs/spec/memory.md, decision 6), as machines are kept in `desk`: no
// table to migrate, and the log stays the truth. Every write checks here what
// a memory may hold, so the tools, the routes and the importer can't differ:
// at most 500 characters, no secret, no hidden character, at most 200 in one scope.
import type { Database } from "bun:sqlite";
import { escapeOf, INVISIBLE } from "../hidden-chars.ts";
import { scanSecrets } from "../import/secrets.ts";
import { appendEvent, eventsOfTypes } from "../store/events.ts";
import { isInside, realish } from "../tools/paths.ts";
import type { StoredEvent } from "../types.ts";
import { MEMORY_THREAD, type MemoryBy, type MemoryEventData, type MemoryScope } from "./events.ts";

export const MAX_MEMORY_CHARS = 500;
export const MAX_PER_SCOPE = 200;

export type Memory = {
  id: string;
  text: string;
  scope: MemoryScope;
  by: MemoryBy;
  reviewed: boolean;
  forgotten: boolean;
  savedAt: string;
};

// What a write gives back: the memory as it now is and the event that changed
// it, or why nothing was written. The caller publishes the event, in the same
// turn, so open tabs hold every memory change: a reconnect replays only what
// comes after a tab's cursor, so an unpublished event is lost to that tab.
export type MemoryResult = { memory: Memory; event: StoredEvent } | { refused: string };

type Clock = { tick(): string };

const MEMORY_TYPES = ["memory.saved", "memory.edited", "memory.reviewed", "memory.forgotten", "memory.restored"];

export function listMemories(db: Database): Memory[] {
  const byId = new Map<string, Memory>();
  for (const event of eventsOfTypes(db, MEMORY_TYPES, MEMORY_THREAD)) {
    if (event.type === "memory.saved") {
      const saved = event.data as MemoryEventData["memory.saved"];
      // The first save of an id wins, so saving it again never replaces a memory.
      if (byId.has(saved.id)) continue;
      byId.set(saved.id, { ...saved, forgotten: false, savedAt: event.at });
      continue;
    }
    const memory = byId.get((event.data as { id: string }).id);
    if (!memory) continue;
    if (event.type === "memory.edited") {
      memory.text = (event.data as MemoryEventData["memory.edited"]).text;
      memory.reviewed = true;
    } else if (event.type === "memory.reviewed") {
      memory.reviewed = true;
    } else if (event.type === "memory.forgotten") {
      memory.forgotten = true;
    } else if (event.type === "memory.restored") {
      memory.forgotten = false;
    }
  }
  return [...byId.values()];
}

// The memories a chat working in `folder` may read, reviewed or not: every
// chat's, and those of the folder or any folder above it, by real path.
export function memoriesFor(db: Database, folder: string): Memory[] {
  const chatFolder = realish(folder);
  return listMemories(db).filter((memory) => {
    if (memory.forgotten) return false;
    if (memory.scope === "owner") return true;
    return isInside(memory.scope.folder, chatFolder);
  });
}

export function newMemoryId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  return "mem-" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// A secret is refused, never redacted and saved (docs/spec/memory.md,
// decision 9). A long random string, which the importer only flags, is
// refused too: here nothing is lost by asking the owner to leave it out.
export function textProblem(text: string): string | undefined {
  if (text.trim() === "") return "A memory needs some text.";
  // Characters, not UTF-16 units, so an emoji counts once.
  const length = [...text].length;
  if (length > MAX_MEMORY_CHARS) return `A memory is at most ${MAX_MEMORY_CHARS} characters; this is ${length}.`;
  const secret = scanSecrets(text, "flag", "prose").findings[0];
  if (secret) return `This looks like a secret (${secret.kind}). desk never saves secrets in memory.`;
  // Refused, not stripped, as a secret is: a reviewed memory goes into new
  // chats' system prompts, so what the owner reads must be all there is.
  const hidden = new Set(Array.from(text.matchAll(INVISIBLE), (match) => escapeOf(match[0])));
  if (hidden.size > 0) {
    const named = [...hidden].slice(0, 3).join(" ");
    const more = hidden.size > 3 ? " and more" : "";
    return `This text holds hidden characters (${named}${more}), which draw as nothing or reorder text. desk never saves them in memory.`;
  }
  return undefined;
}

function sameScope(a: MemoryScope, b: MemoryScope): boolean {
  if (a === "owner" || b === "owner") return a === b;
  return a.folder === b.folder;
}

function scopeIsFull(memories: Memory[], scope: MemoryScope): string | undefined {
  const kept = memories.filter((memory) => !memory.forgotten && sameScope(memory.scope, scope));
  if (kept.length < MAX_PER_SCOPE) return undefined;
  const where = scope === "owner" ? "Every chat" : "This folder";
  return `${where} already has ${MAX_PER_SCOPE} memories; forget some in Settings → Memory.`;
}

// Appends one change and gives back the memory as the fold now has it.
function append<T extends keyof MemoryEventData>(db: Database, node: string, clock: Clock, id: string, type: T, data: MemoryEventData[T]): MemoryResult {
  const event = appendEvent(db, node, clock, { thread: MEMORY_THREAD, type, data });
  return { memory: listMemories(db).find((memory) => memory.id === id)!, event };
}

export type NewMemory = { text: string; scope: MemoryScope; by: MemoryBy; reviewed: boolean };

export function saveMemory(db: Database, node: string, clock: Clock, input: NewMemory): MemoryResult {
  const problem = textProblem(input.text);
  if (problem) return { refused: problem };
  // Matched by real path later, so a folder reached through a link is stored as where it leads.
  const scope: MemoryScope = input.scope === "owner" ? "owner" : { folder: realish(input.scope.folder) };
  const memories = listMemories(db);
  const full = scopeIsFull(memories, scope);
  if (full) return { refused: full };
  let id = newMemoryId();
  while (memories.some((memory) => memory.id === id)) id = newMemoryId();
  return append(db, node, clock, id, "memory.saved", { id, text: input.text, scope, by: input.by, reviewed: input.reviewed });
}

// The owner's own changes to one memory. Each refuses an id that isn't
// there, and a change that wouldn't change anything.
export function editMemory(db: Database, node: string, clock: Clock, id: string, text: string): MemoryResult {
  const memory = listMemories(db).find((memory) => memory.id === id);
  if (!memory) return { refused: `No memory has the id ${id}.` };
  if (memory.forgotten) return { refused: "This memory is forgotten; restore it first." };
  const problem = textProblem(text);
  if (problem) return { refused: problem };
  return append(db, node, clock, id, "memory.edited", { id, text });
}

export function reviewMemory(db: Database, node: string, clock: Clock, id: string): MemoryResult {
  const memory = listMemories(db).find((memory) => memory.id === id);
  if (!memory) return { refused: `No memory has the id ${id}.` };
  if (memory.reviewed) return { refused: "This memory is already kept." };
  return append(db, node, clock, id, "memory.reviewed", { id });
}

export function forgetMemory(db: Database, node: string, clock: Clock, id: string, by: MemoryEventData["memory.forgotten"]["by"]): MemoryResult {
  const memory = listMemories(db).find((memory) => memory.id === id);
  if (!memory) return { refused: `No memory has the id ${id}.` };
  if (memory.forgotten) return { refused: "This memory is already forgotten." };
  return append(db, node, clock, id, "memory.forgotten", { id, by });
}

// A restore counts against the cap too, or forgetting one, saving another
// and restoring the first would pass it.
export function restoreMemory(db: Database, node: string, clock: Clock, id: string): MemoryResult {
  const memories = listMemories(db);
  const memory = memories.find((memory) => memory.id === id);
  if (!memory) return { refused: `No memory has the id ${id}.` };
  if (!memory.forgotten) return { refused: "This memory isn't forgotten." };
  const full = scopeIsFull(memories, memory.scope);
  if (full) return { refused: full };
  return append(db, node, clock, id, "memory.restored", { id });
}
