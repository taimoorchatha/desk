// One chat's own compaction settings (docs/spec/compaction.md, decision 17).
// settings.json's compaction block is every chat's default; a chat can differ
// through compaction.chat_set, a package event the builder never reads. It
// decides when desk compacts, never what a request holds.
import type { StoredEvent } from "../types.ts";

export const CHAT_SET = "compaction.chat_set";

export type ChatSet = { auto?: boolean; flavour?: string };

// The newest value of each field wins; a field never set is left out, so it
// falls back to settings.json. events: the chat's view in thread order.
export function chatSettings(events: StoredEvent[]): ChatSet {
  const chat: ChatSet = {};
  for (const event of events) {
    if (event.type !== CHAT_SET) continue;
    const set = event.data as ChatSet;
    if (set.auto !== undefined) chat.auto = set.auto;
    if (set.flavour !== undefined) chat.flavour = set.flavour;
  }
  return chat;
}
