// Opening a terminal (docs/spec/terminal.md, decision 6): the palette's "New
// terminal", Ctrl+Shift+`, and "New terminal" under the New thread caret. All
// three start one on desk and show it below the focused pane. While the
// switch is off the palette says how to turn it on, and the other two aren't shown.
import { useState } from "react";
import { postJson } from "../../api.ts";
import { registeredIds, type Command, type CommandContext, type Keybinding } from "../../slots.tsx";
import { refreshTerminals, showInPanes, terminalIsOn, terminalOffWhy, useTerminals } from "./status.tsx";
import "./opening.css";

const NEW_TERMINAL = "terminal.new";
const OFF_REASON = "off. Turn it on in Settings, Terminal.";
// The grid is a first guess: the tab fits it to its box as soon as it shows.
const FIRST_GRID = { cols: 80, rows: 24 };

// An empty folder is the server's default. Throws with desk's words when it refuses.
async function openTerminal(folder: string): Promise<void> {
  // A shell started with no pane to show it would run with nothing on screen.
  if (!registeredIds().includes("panes")) throw new Error("Terminals open in a pane, and the panes package is off. Turn it on in Settings, Packages.");
  const created = await postJson("/api/terminals", { folder: folder || undefined, ...FIRST_GRID });
  showInPanes(created.id, created.folder);
  void refreshTerminals();
}

// In the folder of the chat the owner is in; none open means the default folder.
function folderOf({ store, thread }: CommandContext): string {
  return store.get().threads.get(thread)?.workspace ?? "";
}

const newTerminal: Command = {
  id: NEW_TERMINAL,
  // Read each time the palette lists its commands, so it follows the switch.
  get title() {
    // Starts with the command's name so searching "new terminal" finds it and says why it is off.
    return terminalIsOn() ? "New terminal" : `New terminal: ${terminalOffWhy() ?? OFF_REASON}`;
  },
  run: async (ctx) => {
    if (!terminalIsOn()) {
      location.hash = "#settings/terminal";
      return;
    }
    await openTerminal(folderOf(ctx));
  },
};

export const openingCommands: Command[] = [newTerminal];
export const openingKeys: Keybinding[] = [{ keys: "Ctrl+Shift+`", command: NEW_TERMINAL, inInputs: true, inTerminals: true, when: terminalIsOn }];

// The `threads.new` slot's entry: opens in the folder the panel shows.
export function NewTerminalEntry({ folder, onDone }: { folder: string; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const { switch: state } = useTerminals();
  if (state !== "on") return null;

  async function start(): Promise<void> {
    try {
      await openTerminal(folder);
      onDone();
    } catch (err) {
      setError(String(err));
    }
  }
  return (
    <>
      <button type="button" className="terminal-new" onClick={() => void start()}>
        New terminal
      </button>
      {error && <p className="error">{error}</p>}
    </>
  );
}
