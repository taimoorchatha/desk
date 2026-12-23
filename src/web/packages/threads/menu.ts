// What desk's right-click menu offers on a chat's row and on a chat's tab
// (docs/spec/context-menu.md, decision 4), including Pin, Unpin and moving a
// pinned chat. Each item posts to the route its ⋯
// button posts to. The two that open something already on screen, Redact title…
// and Under this chat, do it through a request the row or the sidebar answers,
// so the confirm and the New chat panel stay where they are.
import { useEffect } from "react";
import { REDACTED } from "../../../store/redact.ts";
import type { ThreadSummary } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { threadLabel } from "../../store.ts";
import type { MenuContext, MenuItem } from "../context/item.ts";
import { orderAfterMove } from "./pinned.ts";

// The ids of panes' "New chat" submenus, one per target since item ids are
// unique. They are named, never imported, so these items survive panes being
// off (they are then hidden, as the spec says).
const NEW_CHAT_ON_CHAT = "panes.new-chat";
const NEW_CHAT_ON_TAB = "panes.new-chat-tab";

type Request = { kind: "redact-title" | "under"; thread: string };
const listeners = new Set<(request: Request) => void>();

function ask(kind: Request["kind"], thread: string): void {
  for (const listener of listeners) listener({ kind, thread });
}

// The row answers redact-title for its chat; the sidebar answers under.
export function useMenuRequests(kind: Request["kind"], answer: (thread: string) => void): void {
  useEffect(() => {
    const listener = (request: Request) => {
      if (request.kind === kind) answer(request.thread);
    };
    listeners.add(listener);
    return () => void listeners.delete(listener);
  });
}

// A tab may show one of the chat's branches; rename, archive and a chat
// under it all belong to the chat's root, which is what a row stands for.
function chatOf(ctx: MenuContext): ThreadSummary | undefined {
  const threads = ctx.store.get().threads;
  const shown = threads.get(ctx.thread);
  return threads.get(shown?.chat ?? ctx.thread);
}

const isTerminalTab = (ctx: MenuContext) => ctx.picked.target.kind === "tab" && ctx.picked.target.key.startsWith("terminal:");
const isSideQuestion = (ctx: MenuContext) => ctx.store.get().threads.get(ctx.thread)?.kind === "btw";
const isNotAChat = (ctx: MenuContext) => isTerminalTab(ctx) || isSideQuestion(ctx) || chatOf(ctx) === undefined;

async function rename(ctx: MenuContext, answer: string): Promise<void> {
  const chat = chatOf(ctx)!;
  const title = answer.trim();
  const isUnchanged = title === "" || title === threadLabel(ctx.store.get(), chat.id);
  if (isUnchanged) return;
  await postJson(`/api/threads/${chat.id}/rename`, { title });
}

// Depth is the route's to refuse, in the panel on send: children.maxDepth is
// the owner's to change, so a fixed limit here would be wrong when it is raised.
function underDisabled(ctx: MenuContext): string | null {
  const chat = chatOf(ctx)!;
  if (chat.kind === "imported") return "Imported chats can't have chats under them.";
  return null;
}

const archiveTitle = (ctx: MenuContext) => (chatOf(ctx)?.archived ? "Restore" : "Archive");

async function setArchived(ctx: MenuContext): Promise<void> {
  const chat = chatOf(ctx)!;
  await postJson(`/api/threads/${chat.id}/archive`, { archived: !chat.archived });
}

const isPinned = (ctx: MenuContext) => chatOf(ctx)?.pinOrder !== undefined;

// An archived chat leaves Pinned and is restored unpinned, so it offers no pin.
const cannotPin = (ctx: MenuContext) => isNotAChat(ctx) || chatOf(ctx)!.archived === true;

async function setPinned(ctx: MenuContext): Promise<void> {
  const chat = chatOf(ctx)!;
  await postJson(`/api/threads/${chat.id}/pin`, { pinned: chat.pinOrder === undefined });
}

// Moving is the menu's way to reorder; dragging a row in the list is the other.
function moveItem(step: -1 | 1): Pick<MenuItem, "hidden" | "run"> {
  const orderOf = (ctx: MenuContext) => orderAfterMove(ctx.store.get().threads.values(), chatOf(ctx)!.id, step);
  return {
    hidden: (ctx) => cannotPin(ctx) || !isPinned(ctx) || orderOf(ctx) === undefined,
    run: async (ctx) => void (await postJson(`/api/threads/${chatOf(ctx)!.id}/pin`, { pinned: true, order: orderOf(ctx) })),
  };
}

// A chat's row and a chat's tab offer these two alike.
const renameItem = {
  title: "Rename…",
  group: "edit",
  ask: "New title",
  hidden: isNotAChat,
  run: (ctx: MenuContext, args: string) => rename(ctx, args),
};
const underItem = {
  title: "Under this chat",
  hidden: (ctx: MenuContext) => isNotAChat(ctx) || chatOf(ctx)!.archived === true,
  disabled: underDisabled,
  run: (ctx: MenuContext) => ask("under", chatOf(ctx)!.id),
};

export const menuItems: MenuItem[] = [
  { ...renameItem, on: "chat", id: "threads.rename" },
  { on: "chat", id: "threads.pin", title: (ctx) => (isPinned(ctx) ? "Unpin" : "Pin"), group: "edit", hidden: cannotPin, run: setPinned },
  { on: "chat", id: "threads.move-up", title: "Move up in Pinned", group: "edit", ...moveItem(-1) },
  { on: "chat", id: "threads.move-down", title: "Move down in Pinned", group: "edit", ...moveItem(1) },
  { on: "chat", id: "threads.archive", title: archiveTitle, group: "danger", run: setArchived },
  {
    on: "chat",
    id: "threads.redact-title",
    title: "Redact title…",
    group: "danger",
    // A title that never came from a rename, or one already blanked, has nothing to redact.
    hidden: (ctx) => !ctx.store.get().events.get(ctx.thread)?.some((event) => event.type === "thread.renamed") || threadLabel(ctx.store.get(), ctx.thread) === REDACTED,
    run: (ctx) => ask("redact-title", ctx.thread),
  },
  { ...underItem, on: "chat", id: "threads.under", under: NEW_CHAT_ON_CHAT },
  { ...renameItem, on: "tab", id: "threads.rename-tab" },
  { ...underItem, on: "tab", id: "threads.under-tab", under: NEW_CHAT_ON_TAB },
];
