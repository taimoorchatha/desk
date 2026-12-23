// The Pinned section's data: which chats it lists and in what order, the list
// without them, and the order a moved chat takes. Pure; it reads summaries only.
import type { ThreadSummary } from "../../../types.ts";
import { listedThreads, type Tree } from "../children/tree.ts";

// A chat the owner pinned and has not put away. A branch has no pin of its own, and a
// workflow's agents are never listed.
function isPinnedChat(thread: ThreadSummary): boolean {
  const isChatRoot = (thread.chat ?? thread.id) === thread.id;
  return thread.pinOrder !== undefined && !thread.archived && isChatRoot && thread.childBy !== "workflow";
}

// In the order the owner gave them; chats with the same order (two browsers
// pinned at once) keep a stable order by id.
export function pinnedChats(listed: ThreadSummary[]): ThreadSummary[] {
  return listed.filter(isPinnedChat).sort((a, b) => a.pinOrder! - b.pinOrder! || (a.id < b.id ? -1 : 1));
}

// The tree without the pinned chats: they sit in Pinned only. What was under a
// pinned chat stays under it, and what it sat under no longer counts it.
export function withoutPinned(tree: Tree, pinned: ThreadSummary[]): Tree {
  if (pinned.length === 0) return tree;
  const ids = new Set(pinned.map((thread) => thread.id));
  const under = new Map<string, ThreadSummary[]>();
  for (const [chat, children] of tree.under) {
    const kept = children.filter((child) => !ids.has(child.id));
    if (kept.length > 0) under.set(chat, kept);
  }
  return { ...tree, top: tree.top.filter((thread) => !ids.has(thread.id)), under };
}

// The order that puts `chat` at `index` among the other pinned chats, between its new neighbours.
export function orderAt(pinned: ThreadSummary[], chat: string, index: number): number {
  const others = pinned.filter((thread) => thread.id !== chat);
  const before = others[index - 1]?.pinOrder;
  const after = others[index]?.pinOrder;
  if (before !== undefined && after !== undefined) return (before + after) / 2;
  if (before !== undefined) return before + 1;
  if (after !== undefined) return after - 1;
  return 1;
}

// The order for moving a pinned chat one place up (-1) or down (1); undefined at the end of the list.
export function orderAfterMove(threads: Iterable<ThreadSummary>, chat: string, step: -1 | 1): number | undefined {
  const pinned = pinnedChats(listedThreads([...threads]));
  const at = pinned.findIndex((thread) => thread.id === chat);
  const to = at + step;
  const isMovable = at !== -1 && to >= 0 && to < pinned.length;
  return isMovable ? orderAt(pinned, chat, to) : undefined;
}
