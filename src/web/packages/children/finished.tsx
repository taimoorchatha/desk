// What the owner sees when a chat under another finishes and nobody waited
// for it (docs/spec/child-chats.md, decision 13): the triage's choice in the
// parent's timeline, and for a "notify", "↳ finished" in the sidebar until
// the owner opens that parent. Which notices the owner has seen is this
// page's own state, kept in localStorage and never sent to desk or a model.
import { useEffect, useSyncExternalStore } from "react";
import type { StoredEvent, ThreadSummary } from "../../../types.ts";
import type { ChatHeaderProps, MessageRendererProps, ThreadMarkProps } from "../../slots.tsx";
import { threadLabel, useStore, useThread, type ClientState, type Store } from "../../store.ts";
import { listedThreads, topRowOf } from "./tree.ts";

// The children package's event on the parent, written by the triage worker
// (src/children/triage.ts). Typed here: the core's types don't name package events.
export type Triaged = {
  child: string;
  task: string;
  choice: "note" | "continue" | "notify";
  by: "worker" | "setting";
  reason?: string;
  failed?: string;
  downgraded?: string;
};

export const isNotify = (event: StoredEvent) => event.type === "child.triaged" && (event.data as Triaged).choice === "notify";

// The newest "notify" in a chat, by cursor; 0 when none. Remembered per event list.
const newest = new WeakMap<StoredEvent[], number>();
export function newestNotify(events: StoredEvent[] | undefined): number {
  if (!events) return 0;
  const known = newest.get(events);
  if (known !== undefined) return known;
  const cursor = events.findLast(isNotify)?.cursor ?? 0;
  newest.set(events, cursor);
  return cursor;
}

const SEEN_KEY = "desk.children.seen";
let seen: Record<string, number> | null = null;
const seenListeners = new Set<() => void>();

// Tests render without a browser, where there is no localStorage.
function seenCursors(): Record<string, number> {
  if (seen) return seen;
  seen = typeof localStorage === "undefined" ? {} : JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}");
  return seen!;
}

export function markSeen(thread: string, cursor: number): void {
  if ((seenCursors()[thread] ?? 0) >= cursor) return;
  seen = { ...seenCursors(), [thread]: cursor };
  if (typeof localStorage !== "undefined") localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  for (const listener of seenListeners) listener();
}

// Which top-level row shows "↳ finished", and the chat it links to. Worked
// out once per change of the log, the list or the seen notices, starting
// from the few chats with an unseen notify, so each row's snapshot is a
// lookup: every row reads it on every event of any chat.
type Marks = { events: ClientState["events"]; threads: ClientState["threads"]; seen: Record<string, number>; byRow: Map<string, string> };
let marks: Marks | null = null;

// The rows as the list draws them, where a chat that continues a record in
// place sits under the record's parent (#127). The log changes on every
// event; the list far less often, so this is made once per list.
let listed: { threads: ClientState["threads"]; byId: Map<string, ThreadSummary> } | null = null;
function listedOf(threads: ClientState["threads"]): Map<string, ThreadSummary> {
  if (listed?.threads === threads) return listed.byId;
  listed = { threads, byId: new Map(listedThreads([...threads.values()]).map((each) => [each.id, each])) };
  return listed.byId;
}

function marksOf(state: ClientState): Map<string, string> {
  const seenNow = seenCursors();
  const isCurrent = marks?.events === state.events && marks.threads === state.threads && marks.seen === seenNow;
  if (isCurrent) return marks!.byRow;
  const byRow = new Map<string, string>();
  for (const [thread, events] of state.events) {
    if (newestNotify(events) <= (seenNow[thread] ?? 0)) continue;
    const byId = listedOf(state.threads);
    const summary = byId.get(thread) ?? state.threads.get(thread);
    if (!summary) continue;
    const row = topRowOf(summary, byId).id;
    // The row's own chat first: opening the row clears it.
    if (!byRow.has(row) || thread === row) byRow.set(row, thread);
  }
  marks = { events: state.events, threads: state.threads, seen: seenNow, byRow };
  return byRow;
}

// A mark changes with the list or the log, and with a notice being seen,
// which never touches the store.
function subscribeToMarks(store: Store, fn: () => void): () => void {
  seenListeners.add(fn);
  const unsubscribe = store.subscribe("threads", fn);
  return () => {
    seenListeners.delete(fn);
    unsubscribe();
  };
}

// Drawn on every row, it shows only on a top-level row, the one that is
// always in view, so a folded family never hides it. That row holds the
// chats under it and their branches, and its own branches and the chats
// under those, as the sidebar's "!" does. It links to the chat whose child
// finished, since opening that chat is what clears it.
export function FinishedMark({ thread }: ThreadMarkProps) {
  const store = useStore();
  const subscribe = (fn: () => void) => subscribeToMarks(store, fn);
  const holder = () => marksOf(store.get()).get(thread) ?? "";
  const chat = useSyncExternalStore(subscribe, holder, holder);
  if (!chat) return null;
  return <a className="child-finished" href={`#t-${chat}`} title="A chat under this one finished">↳ finished</a>;
}

// Whether any chat has a notice the owner has not seen, for the strip that
// stands in for a hidden list, which draws no row to carry "↳ finished".
export function useAnyFinished(store: Store): boolean {
  const subscribe = (fn: () => void) => subscribeToMarks(store, fn);
  const anyMark = () => marksOf(store.get()).size > 0;
  return useSyncExternalStore(subscribe, anyMark, anyMark);
}

// In the header of every open chat: opening a chat sees its notices.
export function SeenWhenOpen({ thread }: ChatHeaderProps) {
  const store = useStore();
  const cursor = newestNotify(useThread(store, thread));
  useEffect(() => {
    if (cursor > 0) markSeen(thread, cursor);
  }, [thread, cursor]);
  return null;
}

const CHOICE_WORDS = { note: "a note", continue: "continue this chat", notify: "notify you" };

// The worker's reason is the model's words, drawn as text.
export function TriagedLine({ event }: MessageRendererProps) {
  const store = useStore();
  const triaged = event.data as Triaged;
  const child = threadLabel(store.get(), triaged.child) ?? triaged.child;
  if (triaged.failed) return <div className="msg notice child-triaged">"{child}" finished (triage failed: {triaged.failed})</div>;
  const who = triaged.by === "worker" ? "the worker chose" : "this chat's setting says";
  return (
    <div className="msg notice child-triaged">
      "{child}" finished: {who} {CHOICE_WORDS[triaged.choice]}
      {triaged.reason && <>. {triaged.reason}</>}
      {triaged.downgraded && <> (not continued: {triaged.downgraded})</>}
    </div>
  );
}
