// Memory's own events (docs/spec/memory.md, decision 6, as changed by
// docs/spec/observational-memory.md, decision 9), appended to the system
// thread `memory` and folded on read by store.ts. They stay out of types.ts,
// as machines' do: nothing outside this package names them.

export const MEMORY_THREAD = "memory";

// Every chat, or chats whose folder is this real path or inside it.
export type MemoryScope = "owner" | { folder: string };

// Who saved a memory: the owner; a chat's `remember` call, allowed on a card
// or saved under the owner's folder switch; a chat's observation line kept as
// a suggestion or saved under that switch; or an import batch.
export type MemoryBy =
  | { owner: true }
  | { thread: string; call: string; model: string; asked: "card" | "rule" }
  | { thread: string; observed: string; line: number; asked: "suggested" | "rule" }
  | { import: string };

export type MemoryEventData = {
  // reviewed: the owner has seen this exact text. Only reviewed memories reach a system prompt.
  "memory.saved": { id: string; text: string; scope: MemoryScope; by: MemoryBy; reviewed: boolean };
  // The owner's edit, which marks it reviewed.
  "memory.edited": { id: string; text: string };
  // The owner kept one a chat saved without asking.
  "memory.reviewed": { id: string };
  // by import: an import batch's undo, so its restore brings back only these.
  "memory.forgotten": { id: string; by: "owner" | { thread: string; call: string } | { import: string } };
  // Undo of a forget.
  "memory.restored": { id: string };
};
