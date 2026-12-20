// Closing a terminal's tab ends its shell on desk (docs/spec/terminal.md,
// section 6), through the panes' `panes.tab-close` slot. The tab's id may be
// older than its shell: Restart gave the tab a newer one.
import type { Item } from "../panes/layout.ts";
import { endTerminal, restartedAs } from "./socket.ts";
import { exitedTerminals, refreshTerminals } from "./status.tsx";

function isRunning(item: Item): boolean {
  if (item.kind !== "terminal") return false;
  const shell = restartedAs(item.id);
  // Asks unless desk's list says the shell has exited. The list is up to 5 s
  // old, and a Restart (here or in another browser tab) makes a shell it
  // doesn't show yet; that one is running.
  return !exitedTerminals().some((each) => each.id === shell);
}

function end(item: Item): void {
  if (item.kind !== "terminal") return;
  void endTerminal(restartedAs(item.id)).then(refreshTerminals);
}

export const terminalCloser = { kind: "terminal", isRunning, end };
