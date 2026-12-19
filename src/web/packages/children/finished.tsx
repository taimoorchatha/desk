// What the owner sees when a chat under another finishes and nobody waited
// for it (docs/spec/child-chats.md, decision 13): the triage's choice in the
// parent's timeline, and for a "notify", "↳ finished" in the sidebar until
// the owner opens that parent. Which notices the owner has seen is this
// page's own state, kept in localStorage and never sent to desk or a model.
import { useEffect, useSyncExternalStore } from "react";
import type { StoredEvent } from "../../../types.ts";
import type { ChatHeaderProps, MessageRendererProps, ThreadMarkProps } from "../../slots.tsx";
import { threadLabel, useStore, useThread, type ClientState } from "../../store.ts";
import { descendantsOf } from "./tree.ts";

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

const isUnseen = (state: ClientState, thread: string) => newestNotify(state.events.get(thread)) > (seenCursors()[thread] ?? 0);

// Drawn on every row, it shows only on a top-level chat, the row that is
// always in view, so a folded family never hides it. It links to the chat
// whose child finished, since opening that chat is what clears it.
export function FinishedMark({ thread }: ThreadMarkProps) {
  const store = useStore();
  const subscribe = (fn: () => void) => {
    seenListeners.add(fn);
    const unsubscribe = store.subscribe("threads", fn);
    return () => {
      seenListeners.delete(fn);
      unsubscribe();
    };
  };
  const holder = () => {
    const state = store.get();
    const summary = state.threads.get(thread);
    const isTop = summary !== undefined && summary.parent === undefined && (summary.chat ?? thread) === thread;
    if (!isTop) return "";
    const family = [thread, ...descendantsOf(state.threads.values(), thread).map((each) => each.id)];
    return family.find((each) => isUnseen(state, each)) ?? "";
  };
  const chat = useSyncExternalStore(subscribe, holder, holder);
  if (!chat) return null;
  return <a className="child-finished" href={`#t-${chat}`} title="A chat under this one finished">↳ finished</a>;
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
