// Client-side view of the event log plus in-flight reply text. Every change
// replaces the map and value it touches, so React can compare snapshots by
// identity, and only the keys whose data changed are notified. The first
// replay is the exception: it writes in place and tells everyone once, at sync.
import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import { branchOf, forkPrefix, joinView } from "../branches/view.ts";
import { rewritesFor } from "../store/redact.ts";
import type { BrowserView, ClientFrame, EventData, PoolState, ServerFrame, StoredEvent, ThreadSummary } from "../types.ts";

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
  // Set by the live socket: "connecting" from open until the replay syncs,
  // "live" from then, "lost" while it waits to try again.
  connection: Connection;
  // When the connection was first lost since it was last live. A socket that
  // opens but drops before syncing keeps it, and it outlives any component.
  lostAt: number | null;
  // How the machine is doing, as the server last said; null until it does. Live only.
  pool: PoolState | null;
  // Threads whose compaction is being written, with its estimated tokens. Live only.
  compacting: Map<string, number>;
  // Each watched chat's browser as its last live.browser frame showed it;
  // null once it closed. Live only, for the Browser panel (docs/spec/browser.md).
  browsers: Map<string, BrowserView | null>;
};

export type Connection = "connecting" | "live" | "lost";

export type Store = ReturnType<typeof createStore>;

const NO_EVENTS: StoredEvent[] = [];
// The title a thread starts with, the server's `defaults.title` in config.ts.
// Until it is renamed, a thread is labelled by its first message instead.
export const DEFAULT_TITLE = "New thread";
// The server holds other chats' messages for 10 s after a typing frame, so a
// frame every 3 s keeps the hold while the owner types, without one per key.
export const TYPING_EVERY_MS = 3000;

function importChange(summary: ThreadSummary, event: StoredEvent): Partial<ThreadSummary> {
  const imported = summary.imported!;
  if (event.type === "import.hidden") return { imported: { ...imported, hidden: (event.data as EventData["import.hidden"]).hidden } };
  if (event.type === "import.parent") return { imported: { ...imported, parent: (event.data as EventData["import.parent"]).parent } };
  if (event.type !== "import.complete") return {};
  const at = atOf((event.data as EventData["import.complete"]).updatedAt);
  const isNewer = at !== undefined && at > summary.updatedAt;
  return isNewer ? { imported: { ...imported, done: true }, updatedAt: at } : { imported: { ...imported, done: true } };
}

// An ISO time as an HLC string (src/node/clock.ts), so it sorts with event times.
function atOf(iso: string | undefined): string | undefined {
  const ms = iso === undefined ? NaN : Date.parse(iso);
  if (Number.isNaN(ms)) return undefined;
  return `${String(ms).padStart(13, "0")}-000000`;
}

export function createStore() {
  let state: ClientState = { cursor: 0, synced: false, threads: new Map(), events: new Map(), live: new Map(), held: new Map(), restart: null, connection: "connecting", lostAt: null, pool: null, compacting: new Map(), browsers: new Map() };
  const listeners = new Map<string, Set<() => void>>();
  // How to reach the server: set by the live socket while it's open.
  let send: ((frame: ClientFrame) => void) | null = null;
  const typedAt = new Map<string, number>();
  // Keys the first replay changed, told all at once when it ends.
  const replayed = new Set<string>();
  // Keys changed since the last animation frame. Telling them once per frame
  // makes a burst of frames one render, and a background tab, where frames
  // don't run, renders nothing until it is shown again.
  const pending = new Set<string>();
  let flushQueued = false;

  function notify(keys: string[]) {
    for (const key of keys) pending.add(key);
    if (typeof requestAnimationFrame !== "function") return flush();
    if (flushQueued) return;
    flushQueued = true;
    requestAnimationFrame(flush);
  }

  function flush() {
    flushQueued = false;
    const keys = [...pending];
    pending.clear();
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

  // Until the first sync nobody is told of changes, so the first replay
  // writes into the maps and arrays in place: copying them per event made a
  // long log quadratic to load. The first `synced` copies them once.
  function addEvent(event: StoredEvent): StoredEvent[] {
    const replaying = !state.synced;
    const current = state.events.get(event.thread) ?? [];
    let list = replaying ? current : [...current];
    list.push(event);
    if (event.type === "event.redacted") list = blankRedacted(list, event);
    const events = replaying ? state.events : new Map(state.events);
    events.set(event.thread, list);
    state = { ...state, cursor: event.cursor, events };
    return list;
  }

  function setThread(summary: ThreadSummary) {
    const threads = state.synced ? new Map(state.threads) : state.threads;
    threads.set(summary.id, summary);
    state = { ...state, threads };
  }

  function updateThread(thread: string, change: Partial<ThreadSummary>): boolean {
    const summary = state.threads.get(thread);
    if (!summary) return false;
    setThread({ ...summary, ...change });
    return true;
  }

  // A thread's history as the model sees it: for a branch, what it inherits
  // from its parent's view, then its own events. Each part is rebuilt only
  // when what it reads changed, so the snapshots are stable for React, and a
  // thread that isn't a branch is its own list.
  type Built = { parent: StoredEvent[]; parentLength: number; sawThrough: boolean; inherited: StoredEvent[]; own: StoredEvent[]; ownLength: number; view: StoredEvent[] };
  const built = new Map<string, Built>();

  // What a branch inherits reads its parent only up to the fork point, then the
  // later redactions of what it kept. A parent that merely gained events after
  // that, none of them a redaction, leaves it as it was: rebuilding it per event
  // would make every event cost the whole history, for every branch.
  function keepsInherited(earlier: Built, parent: StoredEvent[]): boolean {
    const hasGrown = parent.length > earlier.parentLength;
    const startsAsBefore = parent[earlier.parentLength - 1] === earlier.parent[earlier.parentLength - 1];
    if (!earlier.sawThrough || !hasGrown || !startsAsBefore) return false;
    return !parent.slice(earlier.parentLength).some((event) => event.type === "event.redacted");
  }

  function viewOf(thread: string): StoredEvent[] {
    const own = state.events.get(thread) ?? NO_EVENTS;
    const branch = branchOf(own);
    if (!branch) return own;
    const parent = viewOf(branch.from);
    const earlier = built.get(thread);
    const parentSame = earlier?.parent === parent && earlier.parentLength === parent.length;
    if (parentSame && earlier.own === own && earlier.ownLength === own.length) return earlier.view;
    const isInheritedKept = earlier !== undefined && (parentSame || keepsInherited(earlier, parent));
    const inherited = isInheritedKept ? earlier.inherited : forkPrefix(parent, branch.after, branch.through);
    // Same inherited part and own events: the view keeps its identity, so what is built from it is reused.
    const isViewKept = isInheritedKept && earlier.own === own && earlier.ownLength === own.length;
    const view = isViewKept ? earlier.view : joinView(inherited, own);
    const sawThrough = isInheritedKept ? earlier.sawThrough : parent.some((event) => event.id === branch.through);
    built.set(thread, { parent, parentLength: parent.length, sawThrough, inherited, own, ownLength: own.length, view });
    return view;
  }

  function applyEvent(event: StoredEvent): string[] {
    // Replay after a reconnect can resend events we already hold.
    if (event.cursor <= state.cursor) return [];

    const thread = event.thread;
    const list = addEvent(event);
    const changed = [`thread:${thread}`];

    if (event.type === "thread.created") {
      const data = event.data as EventData["thread.created"];
      const { branch } = data;
      const summary: ThreadSummary = { id: thread, title: data.title, model: data.model, updatedAt: event.at, running: false, workspace: data.workspace };
      if (branch) Object.assign(summary, { chat: branch.chat, branchFrom: branch.from, branchAfter: branch.after });
      if (data.kind === "btw" || data.kind === "imported") summary.kind = data.kind;
      if (data.parent) Object.assign(summary, { parent: data.parent.thread, childBy: data.parent.by, depth: data.parent.depth });
      if (data.imported) {
        const { source, id, createdAt, updatedAt } = data.imported;
        summary.imported = { source, id, done: false, hidden: false };
        summary.updatedAt = atOf(updatedAt ?? createdAt) ?? event.at;
      }
      if (data.continues?.inPlace) summary.inPlaceOf = data.continues.record;
      setThread(summary);
      changed.push("threads", `chat:${branch?.chat ?? thread}`);
      return changed;
    }

    // A branch shows its ancestors' events, so it listens to its whole chat.
    changed.push(`chat:${state.threads.get(thread)?.chat ?? thread}`);
    const summary = state.threads.get(thread);
    // A record sorts by its chat's own activity, not by when desk imported or renamed it.
    // Pinning is not activity, as the server's projection has it.
    const change: Partial<ThreadSummary> = summary?.imported ? importChange(summary, event) : { updatedAt: event.at };
    if (event.type === "thread.pinned") {
      delete change.updatedAt;
      const pin = event.data as EventData["thread.pinned"];
      change.pinOrder = pin.pinned ? pin.order : undefined;
    }
    if (event.type === "thread.renamed") change.title = (event.data as EventData["thread.renamed"]).title;
    if (event.type === "thread.archived") change.archived = (event.data as EventData["thread.archived"]).archived;
    if (event.type === "thread.workspace_changed") change.workspace = (event.data as EventData["thread.workspace_changed"]).workspace;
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

  function applyLive(frame: Extract<ServerFrame, { executionId: string }>): string[] {
    const current = state.live.get(frame.thread);
    const sameReply = current?.executionId === frame.executionId;
    const base = sameReply ? current : { executionId: frame.executionId, text: "" };

    if (frame.type === "live.text") setLive(frame.thread, { ...base, text: base.text + frame.delta });
    if (frame.type === "live.snapshot") setLive(frame.thread, { ...base, text: frame.text });
    if (frame.type === "live.status") setLive(frame.thread, { ...base, status: frame.text });
    return [`live:${frame.thread}`];
  }

  function apply(frame: ServerFrame) {
    if (frame.type === "event") {
      const changed = applyEvent(frame.event);
      if (state.synced) return notify(changed);
      for (const key of changed) replayed.add(key);
      return;
    }
    if (frame.type === "synced") {
      const cursor = Math.max(state.cursor, frame.cursor);
      if (state.synced) {
        // An "ended" frame sent while the socket was away is never replayed,
        // so a row from before would stay with nothing to end it.
        const stale = [...state.compacting.keys()].map((thread) => `compacting:${thread}`);
        state = { ...state, cursor, restart: null, connection: "live", lostAt: null, compacting: new Map() };
        return notify(["restart", "connection", ...stale]);
      }
      // New identities for everything the replay wrote in place, so React
      // sees the change.
      const events = new Map<string, StoredEvent[]>();
      for (const [thread, list] of state.events) events.set(thread, [...list]);
      state = { ...state, cursor, synced: true, restart: null, connection: "live", lostAt: null, events, threads: new Map(state.threads) };
      const keys = [...replayed, "synced", "restart", "connection"];
      replayed.clear();
      return notify(keys);
    }
    if (frame.type === "dev.restarting" || frame.type === "dev.failed") {
      state = { ...state, restart: frame.type === "dev.restarting" ? "restarting" : "failed" };
      return notify(["restart"]);
    }
    if (frame.type === "pool.state") {
      state = { ...state, pool: frame };
      return notify(["pool"]);
    }
    // The compaction package's live row reads it (docs/spec/compaction.md, CPH).
    if (frame.type === "compaction.live") {
      const compacting = new Map(state.compacting);
      if (frame.state === "running") compacting.set(frame.thread, frame.before);
      else compacting.delete(frame.thread);
      state = { ...state, compacting };
      return notify([`compacting:${frame.thread}`]);
    }
    if (frame.type === "live.browser") {
      const browsers = new Map(state.browsers);
      browsers.set(frame.thread, frame.view);
      state = { ...state, browsers };
      return notify([`browser:${frame.thread}`]);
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

  function setConnection(connection: Connection) {
    if (state.connection === connection) return;
    const lostAt = connection === "lost" ? (state.lostAt ?? Date.now()) : state.lostAt;
    state = { ...state, connection, lostAt };
    notify(["connection"]);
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

  return { apply, get: () => state, subscribe, viewOf, hold, attach, typed, setConnection };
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

// What the thread's chat shows and sends: its own events, and for a branch the
// parent's up to where it forked. Own events notify under `thread:` and an
// ancestor's under `chat:`, which a branch's chat id is known by once it exists.
export function useView(store: Store, id: string): StoredEvent[] {
  const chat = store.get().threads.get(id)?.chat ?? id;
  const snapshot = () => store.viewOf(id);
  const subscribe = (fn: () => void) => {
    const unsubscribes = [store.subscribe(`thread:${id}`, fn), store.subscribe(`chat:${chat}`, fn)];
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

// The thread a tab holds. A row drawn from an inherited event belongs to
// another thread (event.thread), but what it does, such as a rewind, goes
// by the tab's own thread, whose view holds it.
export const TabThreadContext = createContext<string | null>(null);

// A package that makes a thread the owner should see asks the shell to show
// it: in the tab that asked (`from`), or in a new pane beside it. A window
// event rather than an import, so no package reaches into the shell.
export const OPEN_THREAD = "desk:open-thread";
export type OpenThread = { from: string; thread: string; beside: boolean };

export function openThreadFrom(detail: OpenThread): void {
  window.dispatchEvent(new CustomEvent(OPEN_THREAD, { detail }));
}

// A boolean snapshot, so the threads map changing for another thread's events
// doesn't re-render the caller.
export function useRunning(store: Store, id: string): boolean {
  const snapshot = () => store.get().threads.get(id)?.running ?? false;
  return useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
}

// What kind of thread it is; undefined for a plain chat, or one this browser doesn't know yet.
export function useThreadKind(store: Store, id: string): ThreadSummary["kind"] {
  const snapshot = () => store.get().threads.get(id)?.kind;
  return useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
}

// The folder a thread works in now. A string snapshot, so other threads'
// events don't re-render the caller.
export function useWorkspace(store: Store, id: string): string | undefined {
  const snapshot = () => store.get().threads.get(id)?.workspace;
  return useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
}

// What the sidebar and the tabs call a thread; undefined while this browser
// doesn't know it. A string snapshot of the thread's own key, so other
// threads' events don't re-render the caller.
export function useThreadLabel(store: Store, id: string): string | undefined {
  const snapshot = () => threadLabel(store.get(), id);
  return useSyncExternalStore((fn) => store.subscribe(`thread:${id}`, fn), snapshot, snapshot);
}

// The chat that continues a record in place (#127), if one does. A scan of
// the list, read only by a record's panel and by opening a tab.
export function inPlaceChatOf(state: ClientState, record: string): string | undefined {
  for (const thread of state.threads.values()) if (thread.inPlaceOf === record) return thread.id;
  return undefined;
}

// The chat whose tab shows a thread: a branch's chat, the chat that continues
// a record in place (#127), or the thread itself. The panes keep one tab per chat by it.
export function chatOfThread(state: ClientState, thread: string): string {
  return state.threads.get(thread)?.chat ?? inPlaceChatOf(state, thread) ?? thread;
}

// The same as a string snapshot, so other threads' events don't re-render the caller.
export function useInPlaceChat(store: Store, record: string): string | undefined {
  const snapshot = () => inPlaceChatOf(store.get(), record);
  return useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
}

export function threadLabel(state: ClientState, id: string): string | undefined {
  const title = state.threads.get(id)?.title;
  if (title !== DEFAULT_TITLE) return title;
  const isOwners = (event: StoredEvent) => event.type === "msg.user" && !(event.data as EventData["msg.user"]).from;
  const firstMessage = state.events.get(id)?.find(isOwners);
  if (!firstMessage) return title;
  return (firstMessage.data as EventData["msg.user"]).text.slice(0, 80);
}

export function useRestart(store: Store): ClientState["restart"] {
  const snapshot = () => store.get().restart;
  return useSyncExternalStore((fn) => store.subscribe("restart", fn), snapshot, snapshot);
}

export function usePool(store: Store): PoolState | null {
  const snapshot = () => store.get().pool;
  return useSyncExternalStore((fn) => store.subscribe("pool", fn), snapshot, snapshot);
}

export function useLostAt(store: Store): number | null {
  const snapshot = () => store.get().lostAt;
  return useSyncExternalStore((fn) => store.subscribe("connection", fn), snapshot, snapshot);
}

export function useSynced(store: Store): boolean {
  const snapshot = () => store.get().synced;
  return useSyncExternalStore((fn) => store.subscribe("synced", fn), snapshot, snapshot);
}

export function useLive(store: Store, id: string): LiveReply | undefined {
  const snapshot = () => store.get().live.get(id);
  return useSyncExternalStore((fn) => store.subscribe(`live:${id}`, fn), snapshot, snapshot);
}

// The estimated tokens of the compaction being written for the thread, if any.
export function useCompacting(store: Store, id: string): number | undefined {
  const snapshot = () => store.get().compacting.get(id);
  return useSyncExternalStore((fn) => store.subscribe(`compacting:${id}`, fn), snapshot, snapshot);
}

// The chat's browser as its last live frame showed it: undefined before any
// frame, null once it closed.
export function useBrowserView(store: Store, id: string): BrowserView | null | undefined {
  const snapshot = () => store.get().browsers.get(id);
  return useSyncExternalStore((fn) => store.subscribe(`browser:${id}`, fn), snapshot, snapshot);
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
