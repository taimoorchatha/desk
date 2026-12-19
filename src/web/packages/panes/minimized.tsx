// A minimized pane's bar: its chat's title and state glyph, as the sidebar
// shows them. A click, Enter or Space restores the pane. The bar never hides
// something that needs the owner: an ask or a failure in any of its tabs shows "!".
import { useSyncExternalStore } from "react";
import { useTabLabel } from "../../branch-labels.ts";
import type { ClientState, Store } from "../../store.ts";
import { terminalName, type Leaf } from "./layout.ts";
import "./minimized.css";

export type BarState = "needs" | "running" | "done" | "idle";

// An ask the owner hasn't answered, or a last reply that failed.
function needsOwner(state: ClientState, thread: string): boolean {
  const events = state.events.get(thread) ?? [];
  const answered = new Set(events.filter((event) => event.type === "perm.answered").map((event) => (event.data as { askId: string }).askId));
  const asking = events.some((event) => event.type === "perm.asked" && !answered.has((event.data as { askId: string }).askId));
  const lastEnd = events.findLast((event) => event.type === "execution.ended");
  const failed = (lastEnd?.data as { outcome: string } | undefined)?.outcome === "failed";
  return asking || failed;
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

// A string snapshot, so other threads' events don't re-render the bar.
function useBarState(store: Store, threads: string[]): BarState {
  const subscribe = (fn: () => void) => {
    const keys = ["threads", ...threads.map((thread) => `thread:${thread}`)];
    const unsubscribes = keys.map((key) => store.subscribe(key, fn));
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
  const snapshot = () => barState(store.get(), threads);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

type Props = { store: Store; leaf: Leaf; direction: "vertical" | "horizontal"; onRestore: () => void };

export function MinimizedBar({ store, leaf, direction, onRestore }: Props) {
  const shown = leaf.tabs[leaf.active]!;
  // A hook can't be skipped, so a terminal asks for the label of no thread and ignores it.
  const chatLabel = useTabLabel(store, shown.kind === "chat" ? shown.thread : "");
  const terminal = shown.kind === "terminal" ? terminalName(shown.folder) : "";
  const label = shown.kind === "chat" ? chatLabel : { shown: `>_ ${terminal}`, full: `terminal ${terminal}` };
  const chats = leaf.tabs.flatMap((tab) => (tab.kind === "chat" ? [tab.thread] : []));
  const state = useBarState(store, chats);
  const title = label?.full ?? "chat";
  const words = WORDS[state] ? `, ${WORDS[state]}` : "";
  return (
    <button className={`pane-bar ${direction} ${state}`} aria-label={`Restore ${title}${words}`} title={`Restore ${title}`} onClick={onRestore}>
      {GLYPHS[state] && <span className="pane-bar-glyph" aria-hidden="true">{GLYPHS[state]}</span>}
      <span className="pane-bar-title">{label?.shown ?? "Loading…"}</span>
    </button>
  );
}
