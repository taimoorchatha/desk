// Which chats have their tangent panel open, and on which topic. View state
// only, so a reload closes every panel; the topics themselves are threads.
import { useSyncExternalStore } from "react";

// `focus` is a request to move the caret into the panel's input, which the
// panel answers once with `focused`.
export type PanelState = { open: boolean; topic?: string; focus: boolean };

const CLOSED: PanelState = { open: false, focus: false };
const states = new Map<string, PanelState>();
const listeners = new Set<() => void>();

export function panelOf(thread: string): PanelState {
  return states.get(thread) ?? CLOSED;
}

// Opens the panel of `thread`. Without `topic` it stays on the one it showed.
export function showPanel(thread: string, change: { topic?: string; focus?: boolean } = {}): void {
  const before = panelOf(thread);
  states.set(thread, { open: true, topic: change.topic ?? before.topic, focus: change.focus ?? false });
  for (const listener of listeners) listener();
}

export function focused(thread: string): void {
  states.set(thread, { ...panelOf(thread), focus: false });
  for (const listener of listeners) listener();
}

export function closePanel(thread: string): void {
  states.set(thread, { ...panelOf(thread), open: false });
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
