// Client-side view of the event log plus in-flight reply text. Every change
// replaces the map and value it touches, so React can compare snapshots by
// identity, and only the keys whose data changed are notified.
import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import { rewritesFor } from "../store/redact.ts";
import type { ClientFrame, EventData, ServerFrame, StoredEvent, ThreadSummary } from "../types.ts";

export type LiveReply = { executionId: string; text: string; status?: string };

export type ClientState = {
  cursor: number;
  synced: boolean; // the first replay has finished, so every thread is known
  threads: Map<string, ThreadSummary>;
  events: Map<string, StoredEvent[]>; // by thread, in cursor order
  live: Map<string, LiveReply>; // by thread
  // Why a thread's composer waits, such as a rewind restoring its files. Only
  // this browser knows; the server makes a message wait out a rewind anyway.
  held: Map<string, string>;
  // Dev mode only: why the server is away. Cleared when a connection syncs again.
  restart: "restarting" | "failed" | null;
};

export type Store = ReturnType<typeof createStore>;

const NO_EVENTS: StoredEvent[] = [];
// The server holds other chats' messages for 10 s after a typing frame, so a
// frame every 3 s keeps the hold while the owner types, without one per key.
export const TYPING_EVERY_MS = 3000;

export function createStore() {
  let state: ClientState = { cursor: 0, synced: false, threads: new Map(), events: new Map(), live: new Map(), held: new Map(), restart: null };
  const listeners = new Map<string, Set<() => void>>();
  // How to reach the server: set by the live socket while it's open.
  let send: ((frame: ClientFrame) => void) | null = null;
  const typedAt = new Map<string, number>();

  function notify(keys: string[]) {
    for (const key of keys) {
      for (const fn of listeners.get(key) ?? []) fn();
    }
  }

  function setLive(thread: string, reply: LiveReply | undefined) {
    const live = new Map(state.live);
    if (reply) live.set(thread, reply);
    else live.delete(thread);
    state = { ...state, live };
  }

  function updateThread(thread: string, change: Partial<ThreadSummary>): boolean {
    const summary = state.threads.get(thread);
    if (!summary) return false;
    const threads = new Map(state.threads);
    threads.set(thread, { ...summary, ...change });
    state = { ...state, threads };
    return true;
  }

  function applyEvent(event: StoredEvent): string[] {
    // Replay after a reconnect can resend events we already hold.
    if (event.cursor <= state.cursor) return [];

    const thread = event.thread;
    const events = new Map(state.events);
    let list = [...(events.get(thread) ?? []), event];
    if (event.type === "event.redacted") list = blankRedacted(list, event);
    events.set(thread, list);
    state = { ...state, cursor: event.cursor, events };
    const changed = [`thread:${thread}`];

    if (event.type === "thread.created") {
      const data = event.data as EventData["thread.created"];
      const threads = new Map(state.threads);
      threads.set(thread, { id: thread, title: data.title, model: data.model, updatedAt: event.at, running: false });
      state = { ...state, threads };
      changed.push("threads");
      return changed;
    }

    const change: Partial<ThreadSummary> = { updatedAt: event.at };
    if (event.type === "thread.renamed") change.title = (event.data as EventData["thread.renamed"]).title;
    // The redaction may have blanked the rename the title came from.
    if (event.type === "event.redacted") change.title = titleOf(list);
    if (event.type === "execution.started") change.running = true;
    if (event.type === "execution.ended") change.running = false;
    if (updateThread(thread, change)) changed.push("threads");

    // The final message replaces the streamed text; a failed reply has no
    // final message, so its partial text goes when the execution ends.
    const endsLiveText = event.type === "msg.assistant" || event.type === "execution.ended";
    if (endsLiveText && state.live.has(thread)) {
      setLive(thread, undefined);
      changed.push(`live:${thread}`);
    }
    return changed;
  }

  function applyLive(frame: Extract<ServerFrame, { thread: string }>): string[] {
    const current = state.live.get(frame.thread);
    const sameReply = current?.executionId === frame.executionId;
    const base = sameReply ? current : { executionId: frame.executionId, text: "" };

    if (frame.type === "live.text") setLive(frame.thread, { ...base, text: base.text + frame.delta });
    if (frame.type === "live.snapshot") setLive(frame.thread, { ...base, text: frame.text });
    if (frame.type === "live.status") setLive(frame.thread, { ...base, status: frame.text });
    return [`live:${frame.thread}`];
  }

  function apply(frame: ServerFrame) {
    if (frame.type === "event") return notify(applyEvent(frame.event));
    if (frame.type === "synced") {
      const firstSync = !state.synced;
      state = { ...state, cursor: Math.max(state.cursor, frame.cursor), synced: true, restart: null };
      return notify(firstSync ? ["synced", "restart"] : ["restart"]);
    }
    if (frame.type === "dev.restarting" || frame.type === "dev.failed") {
      state = { ...state, restart: frame.type === "dev.restarting" ? "restarting" : "failed" };
      return notify(["restart"]);
    }
    notify(applyLive(frame));
  }

  function subscribe(key: string, fn: () => void) {
    const set = listeners.get(key) ?? new Set();
    set.add(fn);
    listeners.set(key, set);
    return () => set.delete(fn);
  }

  // `why` is shown in place of the composer's hint; null lets it send again.
  function hold(thread: string, why: string | null) {
    const held = new Map(state.held);
    if (why === null) held.delete(thread);
    else held.set(thread, why);
    state = { ...state, held };
    notify([`held:${thread}`]);
  }

  function attach(sender: ((frame: ClientFrame) => void) | null) {
    send = sender;
  }

  // The owner is typing in a chat, which holds other chats' messages back.
  function typed(thread: string, now = Date.now()) {
    const last = typedAt.get(thread);
    const isRecent = last !== undefined && now - last < TYPING_EVERY_MS;
    if (isRecent || !send) return;
    typedAt.set(thread, now);
    send({ type: "typing", thread });
  }

  return { apply, get: () => state, subscribe, hold, attach, typed };
}

// The server rewrote the target, and its tool call's partner, before sending
// event.redacted; the copies this browser already holds are blanked to match.
function blankRedacted(events: StoredEvent[], redaction: StoredEvent): StoredEvent[] {
  const { target } = redaction.data as EventData["event.redacted"];
  const targetEvent = events.find((event) => event.id === target);
  if (!targetEvent) return events;
  const rewrites = rewritesFor(targetEvent, events);
  return events.map((event) => (rewrites.has(event.id) ? { ...event, data: rewrites.get(event.id) } : event));
}

// The newest rename's title, or the one the thread was created with.
function titleOf(events: StoredEvent[]): string | undefined {
  const named = events.findLast((event) => event.type === "thread.renamed" || event.type === "thread.created");
  if (!named) return undefined;
  return (named.data as { title: string }).title;
}

// ---------- React hooks ----------
// Each snapshot getter doubles as the server snapshot, so the UI can be
// rendered to a string in tests.

export function useThreads(store: Store): ThreadSummary[] {
  const snapshot = () => store.get().threads;
  const threads = useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
  return useMemo(() => [...threads.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [threads]);
}

export function useThread(store: Store, id: string): StoredEvent[] {
  const snapshot = () => store.get().events.get(id) ?? NO_EVENTS;
  return useSyncExternalStore((fn) => store.subscribe(`thread:${id}`, fn), snapshot, snapshot);
}

export function useRestart(store: Store): ClientState["restart"] {
  const snapshot = () => store.get().restart;
  return useSyncExternalStore((fn) => store.subscribe("restart", fn), snapshot, snapshot);
}

export function useSynced(store: Store): boolean {
  const snapshot = () => store.get().synced;
  return useSyncExternalStore((fn) => store.subscribe("synced", fn), snapshot, snapshot);
}

export function useLive(store: Store, id: string): LiveReply | undefined {
  const snapshot = () => store.get().live.get(id);
  return useSyncExternalStore((fn) => store.subscribe(`live:${id}`, fn), snapshot, snapshot);
}

export function useHeld(store: Store, id: string): string | undefined {
  const snapshot = () => store.get().held.get(id);
  return useSyncExternalStore((fn) => store.subscribe(`held:${id}`, fn), snapshot, snapshot);
}

// The store the App renders from, for packages to read with the hooks above.
export const StoreContext = createContext<Store | null>(null);

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useStore needs the App's StoreContext");
  return store;
}
