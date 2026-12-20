// What a package that owns a kind of tab says about closing one, through the
// `panes.tab-close` slot. The terminal package uses it to end its shell, so
// the panes never import terminal code.
import { contributionsOf } from "../../slots.tsx";
import type { Item } from "./layout.ts";

// isRunning: whether closing the tab would lose something, so the tab asks first.
// end: runs once, in the browser tab where the owner closed it.
export type TabCloser = { kind: string; isRunning?: (item: Item) => boolean; end: (item: Item) => void };

export function closerFor(item: Item): TabCloser | undefined {
  const closers = contributionsOf("panes.tab-close") as unknown as TabCloser[];
  return closers.find((closer) => closer.kind === item.kind);
}
