// Observational memory's own events (docs/spec/observational-memory.md,
// decision 2), appended to the chat's own thread. The request builder ignores
// them, so a pass or a reflection never changes a request's bytes. They stay
// out of types.ts: only the store's usage fold, redaction and branches name
// them, by their type strings.
import type { ReplyContent, Usage } from "../types.ts";

export type ObserveEventData = {
  // One observer pass over the items after `from` (exclusive) up to `through`,
  // both ends of requests the chat sent.
  "om.observed": {
    from: string | null; // the previous pass's `through`, or the active compaction's; null = the chat's start
    through: string; // a request end: the parent of a stored reply (compaction.md, decision 15)
    model: string;
    provider?: string;
    content: ReplyContent; // the observer's reply, exactly as returned
    usage: Usage;
    tokens: number; // the range's size
  };
  // A reflection: stands in for every pass up to and including `through`, an om.observed id.
  "om.reflected": { through: string; model: string; provider?: string; content: ReplyContent; usage: Usage; retried?: true };
  "om.failed": { what: "observe" | "reflect"; reason: string; model?: string; provider?: string; usage?: Usage };
  // The owner's Dismiss of a suggested memory (decision 10).
  "om.suggestion_dismissed": { observed: string; line: number };
};
