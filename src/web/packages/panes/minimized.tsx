// A minimized pane's bar: its chat's title and state glyph, as the sidebar
// shows them. A click, Enter or Space restores the pane. The bar never hides
// something that needs the owner: an ask or a failure in any of its tabs shows
// "!", and what a tab needs shows as the gold mark with its next step, drawn
// by the package that fills thread.need; with none, the "!" says it.
import { useSyncExternalStore } from "react";
import { useTabLabel } from "../../branch-labels.ts";
import { contributionsOf, Slot, useRegistry } from "../../slots.tsx";
import type { ClientState, Store } from "../../store.ts";
import { needOf } from "../needs-you/need.ts";
import { terminalName, type Leaf } from "./layout.ts";
import "./minimized.css";

export type BarState = "needs" | "running" | "done" | "idle";

// What the chat needs from the owner (needs-you/need.ts), or a last reply that failed.
function needsOwner(state: ClientState, thread: string): boolean {
  const events = state.events.get(thread) ?? [];
  const lastEnd = events.findLast((event) => event.type === "execution.ended");
  const failed = (lastEnd?.data as { outcome: string } | undefined)?.outcome === "failed";
  return needOf(events) !== null || failed;
}

// The first tab that needs the owner, whose next step the bar says.
function barNeedThread(state: ClientState, threads: string[]): string | null {
  return threads.find((thread) => needOf(state.events.get(thread)) !== null) ?? null;
}

export function barNext(state: ClientState, threads: string[]): string | null {
  const thread = barNeedThread(state, threads);
  return thread === null ? null : needOf(state.events.get(thread))!.next;
}

// Needing the owner wins over replying, which wins over finished.
export function barState(state: ClientState, threads: string[]): BarState {
  if (threads.some((thread) => needsOwner(state, thread))) return "needs";
  if (threads.some((thread) => state.threads.get(thread)?.running)) return "running";
  const hasReplied = threads.some((thread) => state.events.get(thread)?.some((event) => event.type === "execution.ended"));
  return hasReplied ? "done" : "idle";
}

const GLYPHS: Record<BarState, string> = { needs: "!", running: "◐", done: "✓", idle: "" };
const WORDS: Record<BarState, string> = { needs: "needs you", running: "replying", done: "done", idle: "" };

// String snapshots, so other threads' events don't re-render the bar.
function useBar(store: Store, threads: string[]): { state: BarState; next: string | null; needThread: string | null } {
  const subscribe = (fn: () => void) => {
    const keys = ["threads", ...threads.map((thread) => `thread:${thread}`)];
    const unsubscribes = keys.map((key) => store.subscribe(key, fn));
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
  const stateNow = () => barState(store.get(), threads);
  const nextNow = () => barNext(store.get(), threads);
  const needThreadNow = () => barNeedThread(store.get(), threads);
  return {
    state: useSyncExternalStore(subscribe, stateNow, stateNow),
    next: useSyncExternalStore(subscribe, nextNow, nextNow),
    needThread: useSyncExternalStore(subscribe, needThreadNow, needThreadNow),
  };
}

type Props = { store: Store; leaf: Leaf; direction: "vertical" | "horizontal"; onRestore: () => void };

export function MinimizedBar({ store, leaf, direction, onRestore }: Props) {
  const shown = leaf.tabs[leaf.active]!;
  // A hook can't be skipped, so a terminal asks for the label of no thread and ignores it.
  const chatLabel = useTabLabel(store, shown.kind === "chat" ? shown.thread : "");
  const terminal = shown.kind === "terminal" ? terminalName(shown.folder) : "";
  const label = shown.kind === "chat" ? chatLabel : { shown: `>_ ${terminal}`, full: `terminal ${terminal}` };
  const chats = leaf.tabs.flatMap((tab) => (tab.kind === "chat" ? [tab.thread] : []));
  const { state, next, needThread } = useBar(store, chats);
  useRegistry();
  const isNeedDrawn = needThread !== null && contributionsOf("thread.need").length > 0;
  const title = label?.full ?? "chat";
  const said = isNeedDrawn ? `needs you: ${next}` : WORDS[state];
  const words = said ? `, ${said}` : "";
  return (
    <button className={`pane-bar ${direction} ${state}`} aria-label={`Restore ${title}${words}`} title={`Restore ${title}`} onClick={onRestore}>
      {GLYPHS[state] && !isNeedDrawn && <span className="pane-bar-glyph" aria-hidden="true">{GLYPHS[state]}</span>}
      <span className="pane-bar-title">{label?.shown ?? "Loading…"}</span>
      {isNeedDrawn && <Slot name="thread.need" props={{ thread: needThread }} />}
    </button>
  );
}
