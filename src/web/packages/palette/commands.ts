// The palette's own commands: what the sidebar, Settings and the Stop button
// do, run by name. Each one posts to the same route its button does.
import { postJson } from "../../api.ts";
import { switchablePackages, switchPackage } from "../../disabled-packages.ts";
import { isTextField } from "../../keys.ts";
import type { Command, CommandContext, Keybinding } from "../../slots.tsx";
import { isPaletteOpen, setPaletteOpen } from "./state.ts";

const NO_THREAD = "Open a chat first.";

export const OPEN_PALETTE = "palette.open";

const openPalette: Command = { id: OPEN_PALETTE, title: "Show commands", run: async () => setPaletteOpen(!isPaletteOpen()) };

const newThread: Command = {
  id: "palette.new-thread",
  title: "New thread",
  run: async () => {
    const { id } = await postJson("/api/threads", {});
    location.hash = `#t-${id}`;
  },
};

const openSettings: Command = { id: "palette.settings", title: "Settings", run: async () => void (location.hash = "#settings") };

const rename: Command = {
  id: "palette.rename",
  title: "Rename thread",
  ask: "New title",
  run: async ({ thread }, args) => {
    if (!thread) return NO_THREAD;
    const title = args.trim();
    if (!title) return "Type the new title.";
    await postJson(`/api/threads/${thread}/rename`, { title });
  },
};

const archive: Command = {
  id: "palette.archive",
  title: "Archive thread",
  run: async ({ thread }) => {
    if (!thread) return NO_THREAD;
    await postJson(`/api/threads/${thread}/archive`, { archived: true });
  },
};

const STOP = "palette.stop";

const stop: Command = {
  id: STOP,
  title: "Stop reply",
  run: async ({ thread }) => {
    if (!thread) return NO_THREAD;
    await postJson(`/api/threads/${thread}/stop`, {});
  },
};

// One "Hide x" or "Show x" for each package the owner may switch. They change
// with what is on, so the palette asks for them each time it lists commands.
export function packageCommands(): Command[] {
  return switchablePackages().map(({ id, isOn }) => ({
    id: `palette.package.${id}`,
    title: `${isOn ? "Hide" : "Show"} ${id}`,
    run: async () => void (await switchPackage(id, !isOn)),
  }));
}

export const paletteCommands = [openPalette, newThread, openSettings, rename, archive, stop];

// Esc is Stop from the message box or from outside any text field. Pressed in
// any other field, or inside an open menu or confirm step, Esc belongs there,
// even where that popup doesn't claim it with preventDefault.
const POPUP = "details[open], [role=menu], [role=dialog], form";
const MESSAGE_BOX = 'textarea[aria-label="Message"]';

function isStopPlace(target: EventTarget | null): boolean {
  const element = target as Element | null;
  // The window or the document: nothing on the page has focus.
  if (!element?.closest) return true;
  if (element.closest(POPUP)) return false;
  return !isTextField(element) || element.matches(MESSAGE_BOX);
}

// Only while there is a reply to stop: otherwise Esc stays the browser's, and
// the palette's own Esc closes it.
function canStop({ store, thread }: CommandContext, target: EventTarget | null): boolean {
  const isRunning = store.get().threads.get(thread)?.running ?? false;
  return isRunning && !isPaletteOpen() && isStopPlace(target);
}

export const paletteKeys: Keybinding[] = [
  { keys: "Mod+K", command: OPEN_PALETTE, inInputs: true },
  { keys: "Escape", command: STOP, inInputs: true, when: canStop },
];
