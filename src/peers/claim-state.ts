// Who holds which file, worked out from the claim events alone. Pure, so the
// server's refusals and the page's claim marks always agree.
import type { EventData, StoredEvent } from "../types.ts";

export const CLAIM_MS = 10 * 60 * 1000;

type Claimed = EventData["file.claimed"];

// The latest claim on each file of a workspace, unless its holder released
// it. `events` holds the file.claimed and file.released events, in log order.
export function latestClaims(events: StoredEvent[], workspace: string): Map<string, StoredEvent> {
  const claims = new Map<string, StoredEvent>();
  for (const event of events) {
    const data = event.data as Claimed;
    if (data.workspace !== workspace) continue;
    const holder = (claims.get(data.path)?.data as Claimed | undefined)?.thread;
    if (event.type === "file.claimed") claims.set(data.path, event);
    if (event.type === "file.released" && holder === data.thread) claims.delete(data.path);
  }
  return claims;
}

// When a claim lapses: 10 minutes after the execution that made it ended, or
// undefined while that execution still runs. `holderEvents` holds at least
// the holder's execution.ended events.
export function claimLapsesAt(claim: StoredEvent, holderEvents: StoredEvent[]): number | undefined {
  const ended = holderEvents.find((event) => event.type === "execution.ended" && event.cursor > claim.cursor);
  if (!ended) return undefined;
  return Number(ended.at.slice(0, 13)) + CLAIM_MS;
}
