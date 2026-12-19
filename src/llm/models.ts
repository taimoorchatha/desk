// What each model accepts, where that changes how desk builds its requests.
// The model list from the API says which effort levels a model takes; these
// are the things it doesn't say.

// Models that take a per-message effort change (beta header
// mid-conversation-output-config-2026-07-01), from the API docs' "Per-message
// effort" page. Any other model, including an unknown one, gets the newest
// effort as the request's top-level value instead, which restarts the cache.
const TAKES_EFFORT_MESSAGES = new Set([
  "claude-fable-5-2",
  "claude-mythos-5-2",
  "claude-fable-5-1",
  "claude-mythos-5-1",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
]);

export function takesEffortMessages(model: string): boolean {
  return TAKES_EFFORT_MESSAGES.has(model);
}

export const EFFORT_MESSAGES_BETA = "mid-conversation-output-config-2026-07-01";

// Models that take on-demand compaction (beta compact-2026-09-04), from the
// Claude API docs' "Compaction on demand" page, read 2026-12-19. A chat on
// any other model gets desk's own summary as text, and a stored block goes
// out as text too, so a model switch never strands a compacted chat.
export const ON_DEMAND_COMPACTION = new Set([
  "claude-fable-5-2",
  "claude-mythos-5-2",
  "claude-fable-5-1",
  "claude-mythos-5-1",
  "claude-fable-5",
  "claude-mythos-5",
  "claude-mythos-preview",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "claude-haiku-5-5",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
]);

export const COMPACTION_BETA = "compact-2026-09-04";
