// Whether a chat's memory save may skip the owner's card (docs/spec/memory.md,
// decision 7; docs/spec/observational-memory.md, decision 10). A guard rail,
// listed in GUARD_RAILS: only the owner's `memory.saveWithoutAsking` in
// permissions.json says yes, for a folder the owner named. A save it lets
// through is kept unreviewed, so it reaches no system prompt until the owner
// keeps it; that is the caller's to record.
import { loadMemorySwitch } from "../permissions/memory.ts";
import type { MemoryScope } from "./events.ts";

// askAlways: this save asks whatever the switch says, as for a chat pinned
// with memory.askAlways (Find memories reads an untrusted transcript).
export type MemorySave = { scope: MemoryScope; askAlways?: boolean };

export function savesWithoutAsking(permissionsFile: string, save: MemorySave): boolean {
  // A note for every chat steers every chat, so it always asks.
  if (save.scope === "owner") return false;
  if (save.askAlways === true) return false;
  // The folder the owner named, exactly: a folder inside it is its own scope
  // with its own switch, so turning one on never reaches another.
  return loadMemorySwitch(permissionsFile).saveWithoutAsking.includes(save.scope.folder);
}
