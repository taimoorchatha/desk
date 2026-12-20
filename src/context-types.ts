// The events of long chats (docs/spec/compaction.md, decision 2), kept apart so
// src/types.ts stays under 500 lines. src/types.ts folds them into EventData
// and re-exports every name, so imports go through it.
import type { ReplyContent } from "./model-types.ts";
import type { Usage } from "./types.ts";

// How the summary was written: the API's signed compaction block, or desk's
// own summary call on the chat's model.
export type CompactionHow = "anthropic" | "desk";

// On a chat continued from another with a summary (decision 11): that chat,
// and the id of the context.summarised event that holds the summary.
export type ContinuesChat = { thread: string; summary: string };

export type ContextEventData = {
  // A summary replaced the conversation up to `through`, from the next request
  // on. content is exactly as the API returned it (invariant 2): the block for
  // "anthropic", the whole summary reply for "desk". tokens are estimates for
  // the meter and the divider. percent: the N of /compact N%, absent for the
  // whole cut. flavour: what wrote it, absent = "summary"; shown, never read by
  // the builder. prepared: the context.prepared event it applied.
  "context.compacted": {
    how: CompactionHow;
    by: "owner" | "auto";
    executionId?: string;
    through: string;
    model: string;
    provider?: string;
    content: ReplyContent;
    stopReason: string | null;
    usage: Usage;
    instructions?: string;
    tokens: { before: number; after: number };
    percent?: number;
    flavour?: string;
    prepared?: string;
  };
  // A summary written in the background and not yet applied. The builder ignores it.
  "context.prepared": {
    through: string;
    how: CompactionHow;
    model: string;
    provider?: string;
    content: ReplyContent;
    stopReason: string | null;
    usage: Usage;
    flavour?: string;
    tokens: { before: number; after: number };
  };
  // usage: set when the failed call was billed.
  "context.compaction_failed": { by: "owner" | "auto"; executionId?: string; model: string; provider?: string; reason: string; usage?: Usage };
  // The owner's Undo: the builder ignores that compaction (its event id) from here on.
  "context.compaction_undone": { compaction: string };
  // Continue in a new chat (decision 11): a summary of this chat up to
  // `through`, written by desk's own call on this chat's model, for the new
  // chat `continuedIn`, which carries it as text. content is exactly as the
  // API returned it. The builder never reads it; this chat is unchanged.
  "context.summarised": {
    through: string;
    model: string;
    provider?: string;
    content: ReplyContent;
    stopReason: string | null;
    usage: Usage;
    instructions?: string;
    continuedIn: string;
  };
};
