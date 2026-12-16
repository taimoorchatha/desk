// The order of a thread's events that every copy of it agrees on. The cursor
// is only this machine's arrival order, and a copy can receive events in
// another order. The key: the hand-off epoch first, so a new home's events
// follow the old home's whatever their clocks say; then the clock; then the
// writing machine and its sequence, which only break a tie between two clocks.
// Pure, with no Bun APIs, so the browser can use it too.
import type { DeskEvent } from "../types.ts";

export function compareEvents(a: DeskEvent, b: DeskEvent): number {
  if (a.epoch !== b.epoch) return a.epoch - b.epoch;
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.origin !== b.origin) return a.origin < b.origin ? -1 : 1;
  return a.originSeq - b.originSeq;
}

export function isBefore(a: DeskEvent, b: DeskEvent): boolean {
  return compareEvents(a, b) < 0;
}

// On a thread's home the log is always in order already, so the request path
// pays one pass, not a sort, and gets back the very array it passed in.
export function threadOrder<T extends DeskEvent>(events: T[]): T[] {
  for (let i = 1; i < events.length; i++) {
    const isOutOfOrder = compareEvents(events[i - 1]!, events[i]!) > 0;
    if (isOutOfOrder) return [...events].sort(compareEvents);
  }
  return events;
}
