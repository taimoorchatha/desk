// The gold "needs you" mark with the one next step, drawn on a chat's row in
// the thread list, on its pane tab and on a minimized pane's bar (issue #140).
// The step is the model's words, so it is drawn as text, never as HTML.
import { useSyncExternalStore } from "react";
import type { ThreadMarkProps } from "../../slots.tsx";
import { useStore, type Store } from "../../store.ts";
import { needOf, type Need } from "./need.ts";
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

export function NeedMark({ thread }: ThreadMarkProps) {
  const need = useNeed(useStore(), thread);
  return need ? <NeedsYouNext next={need.next} /> : null;
}
