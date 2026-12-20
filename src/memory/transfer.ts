// Saved memories between desks (docs/spec/memory.md, decision 12, kept by
// docs/spec/observational-memory.md, decision 9). `desk export --memories`
// writes them as desk-import lines; importing such a file saves each one
// unreviewed under its import batch, so it reaches chats only through
// `recall` until the owner keeps it; an id already here is skipped, so
// importing again adds nothing; undoing the batch forgets them. And the
// fixed task of Find memories, which src/import/continue.ts starts.
import type { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import type { Bus } from "../bus.ts";
import { checkLine, headerLine, type ReadProblem, tidyFields } from "../import/form.ts";
import { readLines, type SourceLine } from "../import/lines.ts";
import { appendEvent, eventsOfTypes } from "../store/events.ts";
import { userHome } from "../config.ts";
import { isInside, realish } from "../tools/paths.ts";
import type { EventData, StoredEvent } from "../types.ts";
import { MEMORY_THREAD, type MemoryEventData, type MemoryScope } from "./events.ts";
import { listMemories, MAX_PER_SCOPE, type Memory, textProblem } from "./store.ts";

// The fixed task of a chat Find memories starts on an imported record. Its
// transcript is untrusted text, so that chat is pinned with askAlways.
export const FIND_MEMORIES_TASK =
  "Read this earlier chat and propose, with remember, any lasting fact about the owner or this project worth keeping. Propose nothing that is a secret or that only mattered then.";

type MemoryWriter = { node: string; clock: { tick(): string }; bus?: Bus };
export type MemoryTally = { new: number; same: number };

// Only a line that could be a memory line is parsed: the file is read once
// more for these, and most of its lines are chats' messages.
const MAYBE_MEMORY = /"type"\s*:\s*"memory"/;

// Deleted for good: its first save was redacted. Its text is blank, and
// nothing may carry it to another desk or bring it back.
function purgedIds(db: Database): Set<string> {
  const redacted = new Set(eventsOfTypes(db, ["event.redacted"], MEMORY_THREAD).map((event) => (event.data as EventData["event.redacted"]).target));
  const saves = eventsOfTypes(db, ["memory.saved"], MEMORY_THREAD).filter((event) => redacted.has(event.id));
  return new Set(saves.map((event) => (event.data as MemoryEventData["memory.saved"]).id));
}

// What `desk export --memories` writes: every memory that isn't forgotten or
// deleted for good, reviewed or not.
export function exportableMemories(db: Database): Memory[] {
  const purged = purgedIds(db);
  return listMemories(db).filter((memory) => !memory.forgotten && !purged.has(memory.id));
}

// An import fills a scope only this far, so a file, however many lines it
// holds, always leaves the owner's own saves, remember and Keep room for 50.
export const MAX_IMPORTED_PER_SCOPE = MAX_PER_SCOPE - 50;

const scopeKey = (scope: MemoryScope) => (scope === "owner" ? "owner" : `folder:${scope.folder}`);

// How many memories each scope keeps, against the store's cap.
function keptPerScope(memories: Memory[]): Map<string, number> {
  const kept = new Map<string, number>();
  for (const memory of memories) if (!memory.forgotten) kept.set(scopeKey(memory.scope), (kept.get(scopeKey(memory.scope)) ?? 0) + 1);
  return kept;
}

// The memory lines of a desk-import file, after a valid header, saved
// unreviewed under `batch`. writer: absent in a check, which only counts.
// A memory refused (a secret, too long, a scope filled as far as an import
// may, a folder desk can't resolve or one holding the home folder) is a
// problem on its line; a line that fails its check, and a file desk can't
// read, are the reader's to report, not this. A failed write
// throws, so the import ends failed rather than claiming memories it never wrote.
export async function importMemories(db: Database, path: string, batch: string, options: { writer?: MemoryWriter; signal?: AbortSignal; onProblem?: (problem: ReadProblem) => void } = {}): Promise<MemoryTally> {
  const tally: MemoryTally = { new: 0, same: 0 };
  // The reader's own guard: a FIFO or /dev/zero would never end, and a pipe
  // would be drained by the check, leaving the write pass nothing.
  const isRegularFile = await stat(path).then((info) => info.isFile(), () => false);
  if (!isRegularFile) return tally;
  const memories = listMemories(db);
  const known = new Set(memories.map((memory) => memory.id));
  const inScope = keptPerScope(memories);
  const home = realish(userHome());

  const lines = readLines(path, options.signal);
  let hasHeader = false;
  try {
    while (!options.signal?.aborted) {
      let next: IteratorResult<SourceLine>;
      try {
        next = await lines.next();
      } catch {
        break;
      }
      if (next.done) break;
      const { n, text } = next.value;
      if (text === undefined || text.trim() === "") continue;
      if (!hasHeader) {
        // The reader reports a file without one, and reads nothing from it.
        hasHeader = headerLine.safeParse(parseOrUndefined(text)).success;
        if (!hasHeader) break;
        continue;
      }
      if (!MAYBE_MEMORY.test(text)) continue;
      const json = parseOrUndefined(text);
      if (json === undefined) continue;
      tidyFields(json);
      const checked = checkLine(json);
      const isMemory = "line" in checked && checked.line.type === "memory";
      if (!isMemory) continue;
      const line = checked.line as Extract<typeof checked.line, { type: "memory" }>;

      // An id already here, or earlier in this file, is the same memory.
      if (known.has(line.id)) {
        tally.same++;
        continue;
      }
      known.add(line.id);
      const leftOut = (refusal: string) => options.onProblem?.({ problem: `memory ${line.id} is left out: ${refusal}`, file: path, line: n });
      // Matched by real path later, as the store keeps every folder scope.
      let scope: MemoryScope = "owner";
      if (line.scope !== "owner") {
        try {
          scope = { folder: realish(line.scope.folder) };
        } catch {
          // realish names the step it gave up on, which isn't the line's folder.
          leftOut("desk can't resolve its folder.");
          continue;
        }
        // "/" or the home folder would reach nearly every chat, yet Settings
        // files it under a folder, not with the notes for every chat.
        if (isInside(scope.folder, home)) {
          leftOut("its folder holds the home folder; an imported memory is for every chat or a folder inside home.");
          continue;
        }
      }
      const isFull = (inScope.get(scopeKey(scope)) ?? 0) >= MAX_IMPORTED_PER_SCOPE;
      const fullText = `${scope === "owner" ? "Every chat" : "This folder"} already has ${MAX_IMPORTED_PER_SCOPE} memories, the most an import fills.`;
      const refusal = textProblem(line.text) ?? (isFull ? fullText : undefined);
      if (refusal !== undefined) {
        leftOut(refusal);
        continue;
      }
      tally.new++;
      inScope.set(scopeKey(scope), (inScope.get(scopeKey(scope)) ?? 0) + 1);
      if (!options.writer) continue;
      const { node, clock, bus } = options.writer;
      const data: MemoryEventData["memory.saved"] = { id: line.id, text: line.text, scope, by: { import: batch }, reviewed: false };
      const event = appendEvent(db, node, clock, { thread: MEMORY_THREAD, type: "memory.saved", data });
      bus?.publish({ type: "event", event });
    }
  } finally {
    // Closes the file when the loop left early, or a write threw.
    await lines.return(undefined);
  }
  return tally;
}

function parseOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// The import batch whose undo is each memory's latest forget, if one is.
function forgottenByUndo(db: Database): Map<string, string> {
  const byUndo = new Map<string, string>();
  for (const event of eventsOfTypes(db, ["memory.forgotten"], MEMORY_THREAD)) {
    const { id, by } = event.data as MemoryEventData["memory.forgotten"];
    if (typeof by === "object" && "import" in by) byUndo.set(id, by.import);
    else byUndo.delete(id);
  }
  return byUndo;
}

// Undo of an import batch forgets the memories it saved; restore brings back
// only those that undo forgot and that are still forgotten, while their scope
// has room an import may fill. One the owner or a chat forgot stays
// forgotten. Returns how many the batch saved, how many changed, and how
// many a full scope kept forgotten, with the store's words for why.
export function hideBatchMemories(db: Database, writer: MemoryWriter, batch: string, hidden: boolean): { total: number; changed: number; full: number; reason?: string } {
  const purged = purgedIds(db);
  const memories = listMemories(db);
  const fromBatch = memories.filter((memory) => {
    const isFromBatch = "import" in memory.by && memory.by.import === batch;
    return isFromBatch && !purged.has(memory.id);
  });
  const inScope = keptPerScope(memories);
  const byUndo = forgottenByUndo(db);

  const { node, clock, bus } = writer;
  let changed = 0;
  let full = 0;
  let reason: string | undefined;
  for (const memory of fromBatch) {
    if (memory.forgotten === hidden) continue;
    let event: StoredEvent;
    if (hidden) {
      event = appendEvent(db, node, clock, { thread: MEMORY_THREAD, type: "memory.forgotten", data: { id: memory.id, by: { import: batch } } });
    } else {
      if (byUndo.get(memory.id) !== batch) continue;
      const key = scopeKey(memory.scope);
      if ((inScope.get(key) ?? 0) >= MAX_IMPORTED_PER_SCOPE) {
        full++;
        const where = memory.scope === "owner" ? "Every chat" : `The folder ${memory.scope.folder}`;
        reason ??= `${where} already has ${MAX_IMPORTED_PER_SCOPE} memories, the most an import fills; forget some in Settings → Memory.`;
        continue;
      }
      inScope.set(key, (inScope.get(key) ?? 0) + 1);
      event = appendEvent(db, node, clock, { thread: MEMORY_THREAD, type: "memory.restored", data: { id: memory.id } });
    }
    bus?.publish({ type: "event", event });
    changed++;
  }
  return { total: fromBatch.length, changed, full, reason };
}
