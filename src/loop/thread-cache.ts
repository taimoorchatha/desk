// Each thread's parsed events, kept in memory so the reply loop doesn't read
// and parse the whole thread again at every step (invariant 5). It is a
// projection that may vanish: it learns each event as it is published, right
// after its commit, and whatever it can't vouch for is read again from the log.
import type { Database } from "bun:sqlite";
import type { Bus } from "../bus.ts";
import { threadEvents } from "../store/events.ts";
import type { StoredEvent } from "../types.ts";

// Threads kept at once, least recently read dropped first, so memory stays
// bounded however many threads desk has run.
export const CACHED_THREADS = 16;

export function createThreadCache(db: Database, bus: Bus) {
  const byThread = new Map<string, StoredEvent[]>();
  const newestCursor = db.query<{ cursor: number | null }, [string]>("SELECT MAX(cursor) AS cursor FROM events WHERE thread = ?");
  const cursorBefore = db.query<{ cursor: number | null }, [string, number]>(
    "SELECT MAX(cursor) AS cursor FROM events WHERE thread = ? AND cursor < ?",
  );

  bus.subscribe((frame) => {
    if (frame.type !== "event") return;
    const { event } = frame;
    const events = byThread.get(event.thread);
    if (!events) return;
    // A redaction rewrote earlier events in the log.
    if (event.type === "event.redacted") {
      byThread.delete(event.thread);
      return;
    }
    const last = events.at(-1)?.cursor ?? 0;
    // A read between two events of one commit has already taken this one from the log.
    if (event.cursor <= last) return;
    // A write nobody published, such as a test's, leaves a gap before this one.
    const follows = (cursorBefore.get(event.thread, event.cursor)?.cursor ?? 0) === last;
    if (follows) events.push(event);
    else byThread.delete(event.thread);
  });

  // The thread's events in log order. Callers must not change the array or its
  // events, and the array grows as later events are published: copy it to
  // keep a fixed view across a write.
  function eventsOf(thread: string): StoredEvent[] {
    // Inside a transaction the log may hold a write that rolls back, and its
    // cursor is then reused, so nothing read there is kept.
    if (db.inTransaction) return threadEvents(db, thread);
    const cached = byThread.get(thread);
    // A write nobody published since the last one leaves the cache behind.
    const newest = newestCursor.get(thread)?.cursor ?? null;
    const isCurrent = cached !== undefined && (cached.at(-1)?.cursor ?? null) === newest;
    const events = isCurrent ? cached : threadEvents(db, thread);
    byThread.delete(thread);
    byThread.set(thread, events);
    const oldest = byThread.keys().next().value;
    if (byThread.size > CACHED_THREADS && oldest !== undefined) byThread.delete(oldest);
    return events;
  }

  return { eventsOf };
}
