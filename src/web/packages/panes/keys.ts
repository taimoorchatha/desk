// The pane shell's keyboard shortcuts, as commands and keybindings that the
// core key listener runs. The mounted shell lends its layout here; with no
// pane shell on the page, the keys stay the browser's.
import type { Command, Keybinding } from "../../slots.tsx";
import { activeKey, cycleTab, focusNth, leaves, minimizePane, moveThread, openTerminal, restoreAll, type Layout } from "./layout.ts";
import { loadMode, saveMode, showsList } from "./mode.ts";

// narrow: whether the splits have collapsed into one pane of tabs. close: the
// shell's way to close a tab, which may ask first and end what the tab held.
type Shell = { layout: () => Layout; change: (next: Layout) => void; close: (key: string) => void; narrow?: () => boolean };
let shell: Shell | null = null;
// A terminal asked for while no shell is on the page (a page such as Settings
// is shown); the next shell to attach shows it.
let waitingTerminal: { id: string; folder: string } | null = null;

// The list layout (docs/spec/mobile.md) lends its rows while it shows, so the
// keys act on rows there: a row folds where a pane would minimize.
type List = { fold: (key: string) => void; maximized: () => string | null; maximize: (key: string | null) => void };
let list: List | null = null;

export function attachList(next: List | null): void {
  list = next;
}

export function attachShell(next: Shell | null): void {
  shell = next;
  if (!next || !waitingTerminal) return;
  const { id, folder } = waitingTerminal;
  waitingTerminal = null;
  next.change(openTerminal(next.layout(), id, folder));
}

// For panes' New chat commands and menu items (menu.ts), which act on the
// mounted layout as the keys do; null while no pane shell is on the page.
export function attachedShell(): Shell | null {
  return shell;
}

// Each command is one step from a layout to the next; null leaves it alone.
function paneCommand(id: string, title: string, step: (layout: Layout) => Layout | null): Command {
  const run = async () => {
    if (!shell) return;
    const next = step(shell.layout());
    if (next) shell.change(next);
  };
  return { id, title, run };
}

async function closeActiveTab(): Promise<void> {
  if (!shell) return;
  const key = activeKey(shell.layout());
  if (key) shell.close(key);
}

// Where the splits don't show (a phone's one pane, or the list), a new pane
// would only change a tree no one sees.
function splitRight(layout: Layout): Layout | null {
  if (shell?.narrow?.() || listShows()) return null;
  const key = activeKey(layout);
  return key ? moveThread(layout, key, layout.focused, "right") : null;
}

// For the terminal package: shows a terminal below the focused pane.
export function showTerminal(id: string, folder: string): void {
  if (!shell) {
    waitingTerminal = { id, folder };
    return;
  }
  shell.change(openTerminal(shell.layout(), id, folder));
}

// Going forward round the focused pane's tabs, one short of a full turn.
function previousTab(layout: Layout): Layout {
  const leaf = leaves(layout.root).find((each) => each.id === layout.focused);
  let next = layout;
  for (let i = 1; i < (leaf?.tabs.length ?? 0); i++) next = cycleTab(next);
  return next;
}

// The same query as mode.ts: below 700 px, Automatic shows the list.
const NARROW = "(max-width: 699px)";

export function listShows(): boolean {
  const narrow = typeof matchMedia !== "undefined" && matchMedia(NARROW).matches;
  return showsList(loadMode(), narrow);
}

// In the list, Ctrl+M folds the focused row and leaves the panes as they are,
// since folding never touches the tree. Below 700 px every tab shares one
// pane, so there is nothing to minimize. The last open pane stays open, and
// minimizePane returns it unchanged.
function minimizeFocused(layout: Layout): Layout | null {
  if (listShows()) {
    const key = activeKey(layout);
    if (key) list?.fold(key);
    return null;
  }
  if (shell?.narrow?.()) return null;
  return minimizePane(layout, layout.focused);
}

// A maximized row is the focused tab, since maximizing selects it, so one
// command both maximizes the focused row and goes back to the list.
async function maximizeRow(): Promise<void> {
  if (!list || !shell) return;
  if (list.maximized() !== null) return list.maximize(null);
  const key = activeKey(shell.layout());
  if (key) list.maximize(key);
}

// Flips what shows now, so Automatic turns into whichever of the two isn't
// showing. Kept in this browser, as the setting is.
async function flipLayout(): Promise<void> {
  saveMode(listShows() ? "panes" : "list");
}

const PANE_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9];

export const paneCommands: Command[] = [
  { id: "panes.close", title: "Close tab", run: closeActiveTab },
  paneCommand("panes.split-right", "Move tab to a new pane on the right", splitRight),
  paneCommand("panes.next-tab", "Next tab", cycleTab),
  paneCommand("panes.previous-tab", "Previous tab", previousTab),
  paneCommand("panes.minimize", "Minimize pane", minimizeFocused),
  paneCommand("panes.restore-all", "Restore minimized panes", restoreAll),
  { id: "panes.maximize", title: "Maximize or restore row", run: maximizeRow },
  { id: "panes.layout", title: "Layout: list / panes", run: flipLayout },
  ...PANE_NUMBERS.map((n) => paneCommand(`panes.focus-${n}`, `Focus pane ${n}`, (layout) => focusNth(layout, n - 1))),
];

const shellIsOn = () => shell !== null;
const hasTab = () => shell !== null && activeKey(shell.layout()) !== null;

// The Alt keys are for the browsers that keep Mod+W and Mod+1..9 for
// themselves. Every pane key works from the message box too, except Alt on a
// Mac, where Option types characters; Ctrl+1..9, Ctrl+\ and Ctrl+M type
// nothing there and Chrome leaves them alone. Off a Mac they are Mod's own keys again.
function bind(keys: string, command: string, when: () => boolean): Keybinding {
  return { keys, command, inInputs: true, when };
}

export const paneKeys: Keybinding[] = [
  // Alt+W first: the right-click menu shows a command's first key, and a browser tab keeps Cmd+W.
  bind("Alt+W", "panes.close", hasTab),
  bind("Mod+W", "panes.close", hasTab),
  bind("Mod+\\", "panes.split-right", hasTab),
  bind("Ctrl+\\", "panes.split-right", hasTab),
  bind("Ctrl+Tab", "panes.next-tab", shellIsOn),
  bind("Alt+]", "panes.next-tab", shellIsOn),
  bind("Alt+[", "panes.previous-tab", shellIsOn),
  bind("Ctrl+M", "panes.minimize", shellIsOn),
  bind("Alt+M", "panes.minimize", shellIsOn),
  bind("Alt+Shift+M", "panes.restore-all", shellIsOn),
  ...PANE_NUMBERS.map((n) => bind(`Mod+${n}`, `panes.focus-${n}`, shellIsOn)),
  ...PANE_NUMBERS.map((n) => bind(`Alt+${n}`, `panes.focus-${n}`, shellIsOn)),
  ...PANE_NUMBERS.map((n) => bind(`Ctrl+${n}`, `panes.focus-${n}`, shellIsOn)),
];
