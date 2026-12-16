// The pane shell's keyboard shortcuts, as a pure function from a key press to
// the next layout. null means the key isn't a shortcut, so the browser keeps it.
import { activeThread, closeThread, cycleTab, focusNth, moveThread, type Layout } from "./layout.ts";

export type KeyPress = { key: string; metaKey: boolean; ctrlKey: boolean };

export function layoutForKey(layout: Layout, press: KeyPress): Layout | null {
  if (press.ctrlKey && press.key === "Tab") return cycleTab(layout);
  const withCommand = press.metaKey || press.ctrlKey;
  if (!withCommand) return null;
  if (/^[1-9]$/.test(press.key)) return focusNth(layout, Number(press.key) - 1);

  const thread = activeThread(layout);
  if (!thread) return null;
  if (press.key === "\\") return moveThread(layout, thread, layout.focused, "right");
  if (press.key === "w") return closeThread(layout, thread);
  return null;
}
