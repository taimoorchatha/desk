// Which chats a browser shows, and YOLO's end when none does
// (docs/spec/yolo.md, "Scope and expiry"). An unpinned YOLO chat that no
// connected tab shows turns off after offAfterClosedMinutes. What each
// connection shows is kept here, per connection, and never stored.
import type { Database } from "bun:sqlite";
import type { Bus } from "../bus.ts";
import { YOLO_DEFAULTS, type YoloSetting } from "../permissions/rules.ts";
import { appendEvent, threadMode } from "../store/events.ts";
import type { EventData, ServerFrame } from "../types.ts";

export type OpenChatsDeps = {
  db: Database;
  node: string;
  clock: { tick(): string };
  bus: Bus;
  setting?: () => YoloSetting;
  after: (ms: number, run: () => void) => () => void; // returns its cancel
};

const DAY_MS = 24 * 60 * 60 * 1000;

export type OpenChats =ReturnType<typeof createOpenChats>;

export function createOpenChats(deps: OpenChatsDeps) {
  const shownBy = new Map<object, Set<string>>();
  const timers = new Map<string, () => void>();

  function isShown(thread: string): boolean {
    for (const threads of shownBy.values()) {
      if (threads.has(thread)) return true;
    }
    return false;
  }

  function needsTimer(thread: string): boolean {
    const { mode, pinned } = threadMode(deps.db, thread);
    return mode !== "default" && !pinned && !isShown(thread);
  }

  // The timer only starts here, so a socket frame or a route's publish never
  // throws because the owner's permissions.json is broken: the grace period
  // falls back to desk's default, which still turns YOLO off.
  function graceMinutes(): number {
    try {
      return (deps.setting?.() ?? YOLO_DEFAULTS).offAfterClosedMinutes;
    } catch {
      return YOLO_DEFAULTS.offAfterClosedMinutes;
    }
  }

  function cancel(thread: string): void {
    timers.get(thread)?.();
    timers.delete(thread);
  }

  // setTimeout fires at once for any delay over 2^31-1 ms (about 24.8 days),
  // so a long grace period is waited out a day at a time.
  function wait(thread: string, msLeft: number, minutes: number): void {
    const ms = Math.min(msLeft, DAY_MS);
    const next = () => (msLeft > ms ? wait(thread, msLeft - ms, minutes) : turnOff(thread, minutes));
    timers.set(thread, deps.after(ms, next));
  }

  function check(thread: string): void {
    if (!needsTimer(thread)) return cancel(thread);
    if (timers.has(thread)) return;
    const minutes = graceMinutes();
    wait(thread, minutes * 60_000, minutes);
  }

  // Looked at again when the timer ends: the owner may have pinned or turned
  // off YOLO meanwhile, and that event already cancelled this timer, but a
  // second look costs one row.
  // The event keeps the grace period it waited, so its notice stays true
  // after the owner edits the setting.
  function turnOff(thread: string, minutes: number): void {
    timers.delete(thread);
    if (!needsTimer(thread)) return;
    const data: EventData["perm.mode_changed"] = { mode: "default", by: "closed", minutes };
    const event = appendEvent(deps.db, deps.node, deps.clock, { thread, type: "perm.mode_changed", data });
    deps.bus.publish({ type: "event", event });
  }

  // threads replaces what this connection showed before.
  function shown(connection: object, threads: string[]): void {
    const before = shownBy.get(connection) ?? new Set<string>();
    shownBy.set(connection, new Set(threads));
    for (const thread of threads) cancel(thread);
    for (const thread of before) check(thread);
  }

  function closed(connection: object): void {
    const before = shownBy.get(connection) ?? new Set<string>();
    shownBy.delete(connection);
    for (const thread of before) check(thread);
  }

  // YOLO turned on, off, pinned or unpinned, by the route or by desk.
  function heard(frame: ServerFrame): void {
    const isModeChange = frame.type === "event" && frame.event.type === "perm.mode_changed";
    if (isModeChange) check(frame.event.thread);
  }

  // A restarted desk has no connections yet. Each unpinned YOLO chat gets its
  // grace period for a browser to come back, so a replayed log never leaves
  // YOLO on in a chat nobody has open.
  const rows = deps.db
    .query<{ thread: string }, []>("SELECT thread FROM perm_modes WHERE mode != 'default' AND pinned = 0")
    .all();
  for (const { thread } of rows) check(thread);
  deps.bus.subscribe(heard);

  return { shown, closed };
}
