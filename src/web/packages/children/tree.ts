// How chats nest in the sidebar and the headers (docs/spec/child-chats.md,
// decision 11). Pure: it reads thread summaries and events, nothing else.
import type { EventData, StoredEvent, ThreadSummary } from "../../../types.ts";

export type Tree = {
  top: ThreadSummary[]; // chats that sit at the top of the list
  under: Map<string, ThreadSummary[]>; // chat id: the chats started under it, in list order
  archived: ThreadSummary[]; // archived chats that no archived parent already holds
  branches: Map<string, ThreadSummary[]>; // chat id: its unarchived branches and side questions
};

const isChatRoot = (thread: ThreadSummary) => (thread.chat ?? thread.id) === thread.id;

// A child of a branch hangs under that branch's chat, the one row the list has.
function anchorOf(thread: ThreadSummary, byId: Map<string, ThreadSummary>): ThreadSummary | undefined {
  if (thread.parent === undefined) return undefined;
  const parent = byId.get(thread.parent);
  if (!parent) return undefined;
  return byId.get(parent.chat ?? parent.id) ?? parent;
}

// The threads the list shows: chats, and imported records an import finished
// and no undo hid. A record names its parent by the source's id, so it hangs
// under the most recently active shown record with that id (import.md, decision
// 12). A loop of parents, which a hand-made file can hold, is cut where it
// closes, so each record in it still shows.
export function listedThreads(threads: ThreadSummary[]): ThreadSummary[] {
  const isShown = (thread: ThreadSummary) => !thread.imported || (thread.imported.done && !thread.imported.hidden);
  const shown = threads.filter(isShown);
  const keyOf = (source: string, id: string) => JSON.stringify([source, id]);
  const byKey = new Map<string, ThreadSummary>();
  for (const thread of shown) {
    if (!thread.imported) continue;
    const key = keyOf(thread.imported.source, thread.imported.id);
    const known = byKey.get(key);
    if (!known || thread.updatedAt > known.updatedAt) byKey.set(key, thread);
  }
  const parentOf = new Map<string, string>();
  for (const thread of shown) {
    const imported = thread.imported;
    const parent = imported?.parent === undefined ? undefined : byKey.get(keyOf(imported.source, imported.parent))?.id;
    if (parent === undefined || parent === thread.id) continue;
    let closesLoop = false;
    for (let at: string | undefined = parent; at !== undefined && !closesLoop; at = parentOf.get(at)) closesLoop = at === thread.id;
    if (!closesLoop) parentOf.set(thread.id, parent);
  }
  const listed = shown.map((thread) => (parentOf.has(thread.id) ? { ...thread, parent: parentOf.get(thread.id) } : thread));
  return inPlace(listed);
}

// A chat that continues a record in place (#127) takes the record's row: its
// place, its parent and the chats under it, sorted by the newer of the two.
// The record's own row goes. A record an undo hid leaves its chat a row of its own.
function inPlace(listed: ThreadSummary[]): ThreadSummary[] {
  const records = new Map(listed.filter((thread) => thread.kind === "imported").map((thread) => [thread.id, thread]));
  const standIn = new Map<string, ThreadSummary>();
  for (const thread of listed) {
    const isStandIn = thread.inPlaceOf !== undefined && records.has(thread.inPlaceOf) && !standIn.has(thread.inPlaceOf);
    if (isStandIn) standIn.set(thread.inPlaceOf!, thread);
  }
  if (standIn.size === 0) return listed;
  const faceOf = (id: string | undefined) => (id === undefined ? undefined : (standIn.get(id)?.id ?? id));
  const result: ThreadSummary[] = [];
  for (const thread of listed) {
    if (thread.inPlaceOf !== undefined && standIn.get(thread.inPlaceOf) === thread) continue;
    const chat = standIn.get(thread.id);
    const parent = faceOf(thread.parent);
    if (!chat) {
      result.push(parent === thread.parent ? thread : { ...thread, parent });
      continue;
    }
    const updatedAt = chat.updatedAt > thread.updatedAt ? chat.updatedAt : thread.updatedAt;
    result.push({ ...chat, parent, updatedAt });
  }
  return result;
}

export function buildTree(threads: ThreadSummary[]): Tree {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const tree: Tree = { top: [], under: new Map(), archived: [], branches: new Map() };
  for (const thread of threads) {
    if (!isChatRoot(thread) && !thread.archived) {
      const chat = thread.chat!;
      const branches = tree.branches.get(chat);
      if (branches) branches.push(thread);
      else tree.branches.set(chat, [thread]);
    }
    // A workflow's agents show on the run's card, never in the list.
    if (!isChatRoot(thread) || thread.childBy === "workflow") continue;
    const anchor = anchorOf(thread, byId);
    // An archived chat whose parent is archived too leaves with that parent.
    if (thread.archived) {
      if (!anchor?.archived) tree.archived.push(thread);
      continue;
    }
    // An archived parent doesn't hide a chat the owner never archived: it may be running.
    if (!anchor || anchor.archived) {
      tree.top.push(thread);
      continue;
    }
    // Pushed, not copied: an import can put thousands of chats under one.
    const under = tree.under.get(anchor.id);
    if (under) under.push(thread);
    else tree.under.set(anchor.id, [thread]);
  }
  return tree;
}

// The chats above this one, nearest first.
export function ancestorsOf(thread: ThreadSummary | undefined, byId: Map<string, ThreadSummary>): string[] {
  const ids: string[] = [];
  for (let at = thread && anchorOf(thread, byId); at && !ids.includes(at.id); at = anchorOf(at, byId)) ids.push(at.id);
  return ids;
}

// The top-level row the list draws a thread in, as buildTree places it: a
// branch sits in its chat's row, a chat in the row of the chat it hangs
// under, and a chat whose parent is archived, or that is archived itself,
// or that is pinned, is a row of its own.
export function topRowOf(thread: ThreadSummary, byId: Map<string, ThreadSummary>): ThreadSummary {
  let row = byId.get(thread.chat ?? thread.id) ?? thread;
  const passed = new Set([row.id]);
  while (!row.archived && row.pinOrder === undefined) {
    const anchor = anchorOf(row, byId);
    if (!anchor || anchor.archived || passed.has(anchor.id)) break;
    passed.add(anchor.id);
    row = anchor;
  }
  return row;
}

// An ask of the owner that no perm.answered closed. Remembered per event list,
// which is a new array whenever the thread gains an event.
const asks = new WeakMap<StoredEvent[], boolean>();
export function hasOpenAsk(events: StoredEvent[] | undefined): boolean {
  if (!events) return false;
  const known = asks.get(events);
  if (known !== undefined) return known;
  const answered = new Set<string>();
  let isOpen = false;
  for (const event of events.toReversed()) {
    if (event.type === "perm.answered") answered.add((event.data as EventData["perm.answered"]).askId);
    const isAsk = event.type === "perm.asked";
    if (isAsk && !answered.has((event.data as EventData["perm.asked"]).askId)) {
      isOpen = true;
      break;
    }
  }
  asks.set(events, isOpen);
  return isOpen;
}

export type Family = { count: number; running: number; needsYou: boolean };

// What a folded line says: the chats directly under it, and how many of those
// are running, themselves or anything under them. An ask is looked for at
// every depth, with each chat's branches and side questions, so a folded line
// never hides one.
export function familyOf(tree: Tree, chat: string, events: Map<string, StoredEvent[]>): Family {
  const children = tree.under.get(chat) ?? [];
  const family: Family = { count: children.length, running: 0, needsYou: false };
  for (const child of children) {
    const below = [child];
    let isRunning = false;
    for (let next = below.pop(); next; next = below.pop()) {
      const own = [next, ...(tree.branches.get(next.id) ?? [])];
      if (own.some((each) => each.running)) isRunning = true;
      if (own.some((each) => hasOpenAsk(events.get(each.id)))) family.needsYou = true;
      below.push(...(tree.under.get(next.id) ?? []));
    }
    if (isRunning) family.running += 1;
  }
  return family;
}

export function chatsWord(count: number): string {
  return count === 1 ? "1 chat" : `${count} chats`;
}

// The line under a folded or open chat: "3 chats · 1 running".
export function familyText(family: Family): string {
  const running = family.running > 0 ? ` · ${family.running} running` : "";
  return `${chatsWord(family.count)}${running}`;
}

// Every thread below a chat, as the server's descendants() reads it: its
// children, theirs, and the branches of each, not the chat's own branches.
export function descendantsOf(threads: Iterable<ThreadSummary>, chat: string): ThreadSummary[] {
  const all = [...threads];
  const found: ThreadSummary[] = [];
  const pending = all.filter((each) => each.parent === chat);
  for (let next = pending.pop(); next; next = pending.pop()) {
    found.push(next);
    const id = next.id;
    pending.push(...all.filter((each) => each.parent === id || (each.chat === id && each.id !== id)));
  }
  return found;
}
