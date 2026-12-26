// What panes add to desk's right-click menu (docs/spec/context-menu.md,
// decision 4): on a chat, a tab and a pane, New chat placed on any side of a
// pane or as a tab in it, and the layout steps the tab's ⋯ and the pane keys
// offer. The palette's five New chat commands place one by the focused pane.
// Each new chat is made at once with Settings' default model, as New thread's
// main button makes one.
import { postJson } from "../../api.ts";
import type { Command } from "../../slots.tsx";
import { chatOfThread, type Store } from "../../store.ts";
import type { MenuContext, MenuItem, MenuTarget } from "../context/item.ts";
import { attachedShell, listShows } from "./keys.ts";
import { activeItem, activeKey, EMPTY_LAYOUT, itemKey, leaves, minimizePane, moveThread, openAt, openBeside, type Edge, type Item, type Layout } from "./layout.ts";

const TOO_NARROW = "The window is too narrow for panes side by side.";
const IN_LIST = "The list shows one row per tab. Choose Layout: Panes in Settings to split.";

// Why the splits can't show: below 700 px they collapse into one pane, and
// Layout: List shows rows at any width.
function noSplitsReason(): string | null {
  if (attachedShell()?.narrow?.()) return TOO_NARROW;
  return listShows() ? IN_LIST : null;
}

type Place = { name: string; title: string; command: string; edge: Edge };

const PLACES: Place[] = [
  { name: "right", title: "Right", command: "New chat on the right", edge: "right" },
  { name: "left", title: "Left", command: "New chat on the left", edge: "left" },
  { name: "above", title: "Above", command: "New chat above", edge: "top" },
  { name: "below", title: "Below", command: "New chat below", edge: "bottom" },
  { name: "tab", title: "As a tab", command: "New chat as a tab", edge: "middle" },
];

// A chat's folder is the one it works in now; a terminal's, the one it started in.
// Undefined leaves the folder to Settings' default.
function folderOf(store: Store, item: Item | null | undefined): string | undefined {
  if (!item) return undefined;
  if (item.kind === "terminal") return item.folder;
  return store.get().threads.get(item.thread)?.workspace;
}

// Where the splits don't show, a side has no meaning.
function sideRefusal(edge: Edge): string | null {
  const isSide = edge !== "middle";
  return isSide ? noSplitsReason() : null;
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
    const refusal = sideRefusal(place.edge);
    if (refusal) return refusal;
    const layout = attachedShell()?.layout() ?? EMPTY_LAYOUT;
    await newChatAt(folderOf(store, activeItem(layout)), layout.focused, place.edge);
  },
}));

// Every item below acts on the mounted panes, so with no pane shell it hides.
const noShell = () => attachedShell() === null;
const layoutNow = (): Layout => attachedShell()!.layout();
const change = (next: Layout) => attachedShell()!.change(next);

type TabTarget = Extract<MenuTarget, { kind: "tab" }>;
type PaneTarget = Extract<MenuTarget, { kind: "pane" }>;
// An item is listed for one kind of target only, so its target is that kind.
const tabOf = (ctx: MenuContext) => ctx.picked.target as TabTarget;
const paneOf = (ctx: MenuContext) => ctx.picked.target as PaneTarget;

function itemAt(layout: Layout, key: string): Item | undefined {
  return leaves(layout.root)
    .flatMap((leaf) => leaf.tabs)
    .find((tab) => itemKey(tab) === key);
}

// Where a new chat goes: its folder, and the pane it is placed by.
type Where = { folder: string | undefined; leaf: string };

// The New chat submenu for one kind of target. Its id is the one threads
// names for its Under this chat, which sits below these five.
function newChatItems(on: MenuItem["on"], submenu: string, where: (ctx: MenuContext, layout: Layout) => Where): MenuItem[] {
  const places = PLACES.map(
    (place): MenuItem => ({
      on,
      id: `${submenu}.${place.name}`,
      title: place.title,
      group: "new",
      under: submenu,
      disabled: () => sideRefusal(place.edge),
      run: (ctx) => {
        const { folder, leaf } = where(ctx, layoutNow());
        return newChatAt(folder, leaf, place.edge);
      },
    }),
  );
  return [{ on, id: submenu, title: "New chat", group: "new", submenu: true, hidden: noShell }, ...places];
}

// The right-clicked chat's pane if it is open, otherwise the focused one.
function byChat(ctx: MenuContext, layout: Layout): Where {
  const holder = leaves(layout.root).find((leaf) => leaf.tabs.some((tab) => itemKey(tab) === ctx.thread));
  const folder = ctx.store.get().threads.get(ctx.thread)?.workspace;
  return { folder, leaf: holder?.id ?? layout.focused };
}

function byTab(ctx: MenuContext, layout: Layout): Where {
  const { key, leaf } = tabOf(ctx);
  return { folder: folderOf(ctx.store, itemAt(layout, key)), leaf };
}

// A pane's own space: the focused tab's folder, or Settings' default with
// nothing open (leaf "", which openAt answers with the first pane).
function byPane(ctx: MenuContext, layout: Layout): Where {
  return { folder: folderOf(ctx.store, activeItem(layout)), leaf: paneOf(ctx).leaf };
}

// A key acts on the focused pane's shown tab. When that is the target, which a
// right-click on a tab or in a pane makes it, the item runs the key's command
// and shows its key. Otherwise, as after Shift+F10 or a long-press, which
// select nothing, a second item does the same to the target itself and shows
// no key, since the key would act elsewhere.
type Step = Omit<MenuItem, "command" | "run" | "submenu">;
function keyed(step: Step, command: string, isFocused: (ctx: MenuContext) => boolean, act: (ctx: MenuContext) => void): MenuItem[] {
  const hiddenAnyway = (ctx: MenuContext) => noShell() || step.hidden?.(ctx) === true;
  return [
    { ...step, command, hidden: (ctx) => hiddenAnyway(ctx) || !isFocused(ctx) },
    { ...step, id: `${step.id}-here`, run: act, hidden: (ctx) => hiddenAnyway(ctx) || isFocused(ctx) },
  ];
}

const tabIsShown = (ctx: MenuContext) => activeKey(layoutNow()) === tabOf(ctx).key;
const paneIsFocused = (ctx: MenuContext) => layoutNow().focused === paneOf(ctx).leaf;

// As the pane's – button: only where the splits show, and never the last open pane.
function cannotMinimize(leaf: string): boolean {
  if (noSplitsReason()) return true;
  const open = leaves(layoutNow().root).filter((each) => !each.minimized);
  const isOpen = open.some((each) => each.id === leaf);
  return !isOpen || open.length === 1;
}

// Split takes a tab out of its pane (context-menu.md, decision 4), so a pane's
// only tab can't be split off. Where the list or a phone's one pane shows,
// the panes a split makes don't show.
function cannotSplit(ctx: MenuContext): string | null {
  const reason = noSplitsReason();
  if (reason) return reason;
  const key = tabOf(ctx).key;
  const holder = leaves(layoutNow().root).find((leaf) => leaf.tabs.some((tab) => itemKey(tab) === key));
  const isOnlyTab = holder?.tabs.length === 1;
  return isOnlyTab ? "This is the pane's only tab." : null;
}

const SPLITS: { name: string; title: string; edge: Edge }[] = [
  { name: "down", title: "Down", edge: "bottom" },
  { name: "left", title: "Left", edge: "left" },
  { name: "up", title: "Up", edge: "top" },
];

function splitTo(ctx: MenuContext, edge: Edge): void {
  const { key, leaf } = tabOf(ctx);
  change(moveThread(layoutNow(), key, leaf, edge));
}

// Closing goes through the shell, which asks first where the tab's package
// says closing loses something (panes.tab-close), as the tab's × does.
const closeTab = (ctx: MenuContext) => attachedShell()!.close(tabOf(ctx).key);

// The sidebar row is the whole chat, so a chat already open, on any of its
// branches, moves the tab it has, as Cmd-click on the row does; so does a
// record continued in place, whose chat is the one in place (#127). Only a
// chat with no tab opens its first thread.
function openChatBeside(ctx: MenuContext): void {
  const layout = layoutNow();
  const chat = chatOfThread(ctx.store.get(), ctx.thread);
  const tabs = leaves(layout.root).flatMap((leaf) => leaf.tabs);
  const chatTab = tabs.find((tab) => tab.kind === "chat" && chatOfThread(ctx.store.get(), tab.thread) === chat);
  change(openBeside(layout, chatTab ? itemKey(chatTab) : ctx.thread));
}

export const paneMenuItems: MenuItem[] = [
  { on: "chat", id: "panes.open-beside", title: "Open in a new pane", group: "open", hidden: noShell, run: openChatBeside },
  ...newChatItems("chat", "panes.new-chat", byChat),

  ...newChatItems("tab", "panes.new-chat-tab", byTab),
  { on: "tab", id: "panes.split", title: "Split", group: "layout", submenu: true, hidden: noShell, disabled: cannotSplit },
  ...keyed({ on: "tab", id: "panes.split-right", title: "Right", under: "panes.split" }, "panes.split-right", tabIsShown, (ctx) => splitTo(ctx, "right")),
  ...SPLITS.map((split): MenuItem => ({ on: "tab", id: `panes.split-${split.name}`, title: split.title, under: "panes.split", run: (ctx) => splitTo(ctx, split.edge) })),
  ...keyed(
    { on: "tab", id: "panes.minimize-tab", title: "Minimize pane", group: "layout", hidden: (ctx) => cannotMinimize(tabOf(ctx).leaf) },
    "panes.minimize",
    tabIsShown,
    (ctx) => change(minimizePane(layoutNow(), tabOf(ctx).leaf)),
  ),
  ...keyed({ on: "tab", id: "panes.close-tab", title: "Close tab", group: "layout" }, "panes.close", tabIsShown, closeTab),

  ...newChatItems("pane", "panes.new-chat-pane", byPane),
  {
    on: "pane",
    id: "panes.restore-all",
    title: "Restore minimized panes",
    group: "layout",
    command: "panes.restore-all",
    hidden: noShell,
    disabled: () => (leaves(layoutNow().root).some((leaf) => leaf.minimized) ? null : "No pane is minimized."),
  },
  ...keyed(
    { on: "pane", id: "panes.minimize-pane", title: "Minimize pane", group: "layout", hidden: (ctx) => cannotMinimize(paneOf(ctx).leaf) },
    "panes.minimize",
    paneIsFocused,
    (ctx) => change(minimizePane(layoutNow(), paneOf(ctx).leaf)),
  ),
];
