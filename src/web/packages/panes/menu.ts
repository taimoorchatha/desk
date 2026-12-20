// New chats placed in the panes: beside a pane on any side, or as a tab in it
// (docs/spec/context-menu.md, decision 4). The palette's five commands place
// one by the focused pane, in the focused tab's folder. Each new chat is made
// at once with Settings' default model, as New thread's main button makes one.
import { postJson } from "../../api.ts";
import type { Command } from "../../slots.tsx";
import type { Store } from "../../store.ts";
import { attachedShell } from "./keys.ts";
import { activeItem, EMPTY_LAYOUT, openAt, type Edge, type Item } from "./layout.ts";

const TOO_NARROW = "The window is too narrow for panes side by side.";

type Place = { name: string; command: string; edge: Edge };

const PLACES: Place[] = [
  { name: "right", command: "New chat on the right", edge: "right" },
  { name: "left", command: "New chat on the left", edge: "left" },
  { name: "above", command: "New chat above", edge: "top" },
  { name: "below", command: "New chat below", edge: "bottom" },
  { name: "tab", command: "New chat as a tab", edge: "middle" },
];

// A chat's folder is the one it works in now; a terminal's, the one it started in.
// Undefined leaves the folder to Settings' default.
function folderOf(store: Store, item: Item | null | undefined): string | undefined {
  if (!item) return undefined;
  if (item.kind === "terminal") return item.folder;
  return store.get().threads.get(item.thread)?.workspace;
}

// Below 700 px the splits collapse into one pane, so a side has no meaning there.
function tooNarrow(edge: Edge): string | null {
  const isSide = edge !== "middle";
  return isSide && attachedShell()?.narrow?.() ? TOO_NARROW : null;
}

// The layout is read after the chat is made, so a change made meanwhile is kept.
// A pane that has gone by then leaves the chat to open as openThread opens one.
async function newChatAt(folder: string | undefined, leaf: string, edge: Edge): Promise<void> {
  const { id } = await postJson("/api/threads", folder ? { workspace: folder } : {});
  const shell = attachedShell();
  if (!shell) {
    location.hash = `#t-${id}`;
    return;
  }
  shell.change(openAt(shell.layout(), id, leaf, edge));
}

export const newChatCommands: Command[] = PLACES.map((place) => ({
  id: `panes.new-${place.name}`,
  title: place.command,
  run: async ({ store }) => {
    const refusal = tooNarrow(place.edge);
    if (refusal) return refusal;
    const layout = attachedShell()?.layout() ?? EMPTY_LAYOUT;
    await newChatAt(folderOf(store, activeItem(layout)), layout.focused, place.edge);
  },
}));
