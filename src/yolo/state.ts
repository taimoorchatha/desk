// YOLO's state for the browser, folded from a thread's events the same way
// the perm_modes projection folds them (docs/spec/yolo.md). The server never
// folds: it reads the row. No Bun APIs, so the page can use it.
import { billedCall } from "../store/billed.ts";
import { countedTokens } from "../store/events.ts";
import type { EventData, PermState, StoredEvent } from "../types.ts";

// since: the id of the event that began the latest YOLO session, kept after
// YOLO turns off so its notice can find what changed during it.
export type YoloState = PermState & { since?: string };

export function yoloState(events: StoredEvent[]): YoloState {
  const state: YoloState = { mode: "default", pinned: false, cap: 0, spent: 0 };
  for (const event of events) {
    if (event.type === "perm.mode_changed") {
      const data = event.data as EventData["perm.mode_changed"];
      const startsSession = state.mode === "default" && data.mode !== "default";
      if (startsSession) {
        state.cap = data.capTurns ?? data.capTokens ?? 0;
        state.spent = 0;
        state.since = event.id;
        if (data.capTurns !== undefined) state.unit = "turns";
        else delete state.unit;
      }
      state.mode = data.mode;
      state.pinned = data.pinned === true;
    }
    if (state.mode === "default") continue;
    if (state.unit === "turns") {
      if (event.type === "execution.ended") state.spent++;
      continue;
    }
    const call = billedCall(event);
    if (call) state.spent += countedTokens(call.usage);
  }
  return state;
}
