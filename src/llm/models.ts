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
