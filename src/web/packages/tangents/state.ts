// Which chats have their tangent panel open, and on which topic. View state
// only, so a reload closes every panel; the topics themselves are threads.
import { useSyncExternalStore } from "react";
import type { BtwQuote } from "../../../types.ts";

// `focus` is a request to move the caret into the panel's input, which the
// panel answers once with `focused`. `quote` is the part of a message the
// next question will be about, until it is asked or dropped.
export type PanelState = { open: boolean; topic?: string; focus: boolean; quote?: BtwQuote };

const CLOSED: PanelState = { open: false, focus: false };
const states = new Map<string, PanelState>();
const listeners = new Set<() => void>();

export function panelOf(thread: string): PanelState {
  return states.get(thread) ?? CLOSED;
}

// Opens the panel of `thread`. Without `topic` it stays on the one it
// showed, and without `quote` it keeps the quote it held.
export function showPanel(thread: string, change: { topic?: string; focus?: boolean; quote?: BtwQuote } = {}): void {
  const before = panelOf(thread);
  const quote = "quote" in change ? change.quote : before.quote;
  states.set(thread, { open: true, topic: change.topic ?? before.topic, focus: change.focus ?? false, quote });
  for (const listener of listeners) listener();
}

export function focused(thread: string): void {
  states.set(thread, { ...panelOf(thread), focus: false });
  for (const listener of listeners) listener();
}

export function closePanel(thread: string): void {
  states.set(thread, { ...panelOf(thread), open: false, quote: undefined });
  for (const listener of listeners) listener();
}

export function usePanel(thread: string): PanelState {
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  };
  const snapshot = () => panelOf(thread);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
