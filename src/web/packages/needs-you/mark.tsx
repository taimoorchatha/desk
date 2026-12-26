// The gold "needs you" mark with the one next step, drawn on a chat's row in
// the thread list, on its pane tab and on a minimized pane's bar (issue #140).
// The step is the model's words, so it is drawn as text, never as HTML.
import { useSyncExternalStore } from "react";
import type { ThreadMarkProps } from "../../slots.tsx";
import { useStore, type Store } from "../../store.ts";
import { chatNeed, needOf, type Need } from "./need.ts";
import "./needs-you.css";

// needOf gives the same object for the same event list, so a snapshot is stable.
export function useNeed(store: Store, thread: string): Need | null {
  const snapshot = () => needOf(store.get().events.get(thread));
  return useSyncExternalStore((fn) => store.subscribe(`thread:${thread}`, fn), snapshot, snapshot);
}

export function NeedsYouNext({ next }: { next: string }) {
  return (
    <span className="needs-you" title={`Needs you: ${next}`}>
      <span className="needs-you-glyph" aria-hidden="true">!</span>
      <span className="needs-you-next">Needs you: {next}</span>
    </span>
  );
}

// A row in the thread list is a whole chat, so its mark reads the chat's
// branches too, as the "Needs you (N)" count does. Every event of the chat
// or of a branch is told under its chat's key.
export function NeedMark({ thread }: ThreadMarkProps) {
  const store = useStore();
  const snapshot = () => chatNeed(store.get(), thread);
  const need = useSyncExternalStore((fn) => store.subscribe(`chat:${thread}`, fn), snapshot, snapshot);
  return need ? <NeedsYouNext next={need.next} /> : null;
}
