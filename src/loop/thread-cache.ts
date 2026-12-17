// Each thread's parsed events, kept in memory so the reply loop doesn't read
// and parse the whole thread again at every step (invariant 5). It is a
// projection that may vanish: it learns each event as it is published, right
// after its commit, and whatever it can't vouch for is read again from the log.
import type { Database } from "bun:sqlite";
import { branchOf, branchView, forkPrefix, joinView } from "../branches/view.ts";
import type { Bus } from "../bus.ts";
import { threadEvents } from "../store/events.ts";
import type { StoredEvent } from "../types.ts";

// Threads kept at once, least recently read dropped first, so memory stays
// bounded however many threads desk has run.
export const CACHED_THREADS = 16;

// A branch's view: the part it inherits, which is fixed until a redaction,
// joined with the `own` events array eventsOf gave, of which `length` are in.
type CachedView = { inherited: StoredEvent[]; own: StoredEvent[]; length: number; view: StoredEvent[] };

// Keeps a Map's most recently used entries: `key` moves to the end, and the
// oldest goes once there are more than CACHED_THREADS.
function touch<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  const oldest = map.keys().next().value;
  if (map.size > CACHED_THREADS && oldest !== undefined) map.delete(oldest);
}

export function createThreadCache(db: Database, bus: Bus) {
  const byThread = new Map<string, StoredEvent[]>();
  const views = new Map<string, CachedView>();
  const newestCursor = db.query<{ cursor: number | null }, [string]>("SELECT MAX(cursor) AS cursor FROM events WHERE thread = ?");
  const cursorBefore = db.query<{ cursor: number | null }, [string, number]>(
    "SELECT MAX(cursor) AS cursor FROM events WHERE thread = ? AND cursor < ?",
  );

  bus.subscribe((frame) => {
    if (frame.type !== "event") return;
    const { event } = frame;
    // A redaction may rewrite an event a branch inherited, even one whose own
    // thread has left the cache. Redactions are rare, so every view is built
    // again rather than tracking which views inherit from which thread.
    if (event.type === "event.redacted") views.clear();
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
    touch(byThread, thread, events);
    return events;
  }

  // The thread's view (src/branches/view.ts), with eventsOf's contract. A
  // thread that isn't a branch is its own view.
  function viewOf(thread: string): StoredEvent[] {
    if (db.inTransaction) return branchView(eventsOf, thread);
    const own = eventsOf(thread);
    const branch = branchOf(own);
    if (!branch) return own;
    let cached = views.get(thread);
    // The first read, or eventsOf read the thread again: joined afresh.
    if (cached?.own !== own) {
      const inherited = cached?.inherited ?? forkPrefix(viewOf(branch.from), branch.after, branch.through);
      cached = { inherited, own, length: own.length, view: joinView(inherited, own) };
    }
    // Own events published since were stored after everything in the view.
    if (own.length > cached.length) {
      cached.view.push(...own.slice(cached.length));
      cached.length = own.length;
    }
    touch(views, thread, cached);
    return cached.view;
  }

  return { eventsOf, viewOf };
}
