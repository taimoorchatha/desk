// Screen readers hear which pane took focus, as the frame shows it on screen
// (panes.css). The live region stays on the page while the panes show, so
// a change of words is read out; with one pane it says nothing.
import { tabLabel } from "../../branch-labels.ts";
import type { Store } from "../../store.ts";
import { activeItem, leaves, terminalName, type Layout } from "./layout.ts";

export function focusWords(store: Store, layout: Layout): string {
  const all = leaves(layout.root);
  const at = all.findIndex((leaf) => leaf.id === layout.focused);
  const item = activeItem(layout);
  if (all.length < 2 || !item) return "";
  const name = item.kind === "chat" ? (tabLabel(store, item.thread) ?? "chat") : `terminal ${terminalName(item.folder)}`;
  return `Pane ${at + 1} of ${all.length} focused: ${name}`;
}

export function FocusAnnouncer({ words }: { words: string }) {
  return (
    <div className="pane-announcer" role="status">
      {words}
    </div>
  );
}
