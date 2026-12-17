// Under the first message after a point where the chat's branches part: "‹ 2 / 3 ›".
// Stepping shows the previous or next alternative in this tab.
import { useContext, useSyncExternalStore } from "react";
import { branchOf } from "../../../branches/view.ts";
import { switchPoints, type Group } from "../../../branches/tree.ts";
import { conversationOrder } from "../../../loop/request.ts";
import type { StoredEvent } from "../../../types.ts";
import type { EventActionProps } from "../../slots.tsx";
import { openThreadFrom, TabThreadContext, useStore, type ClientState, type Store } from "../../store.ts";

// `point` is the item the branches part after, null for the start.
export type Switcher = { groups: Group[]; mine: number; point: string | null };
type Switchers = Map<string, Switcher>;

// Each thread's conversation items; a view keeps its identity until it changes.
const orders = new WeakMap<StoredEvent[], StoredEvent[]>();
function orderOf(view: StoredEvent[]) {
  const known = orders.get(view) ?? conversationOrder(view);
  orders.set(view, known);
  return known;
}

// A branch made to edit a message isn't an alternative until it has one.
function isUnsentEdit(state: ClientState, thread: string): boolean {
  const own = state.events.get(thread) ?? [];
  return branchOf(own)?.how === "edit" && !own.some((event) => event.type === "msg.user");
}

// For the chat of `tab`: the event each switcher sits under, with the
// alternatives and which one this tab shows. Archived branches, side
// questions and unsent edits aren't alternatives.
function compute(store: Store, tab: string): Switchers {
  const state = store.get();
  const chat = state.threads.get(tab)?.chat ?? tab;
  const members = [...state.threads.values()].filter((thread) => {
    const isOfChat = (thread.chat ?? thread.id) === chat && thread.kind !== "btw";
    return isOfChat && (thread.id === tab || (!thread.archived && !isUnsentEdit(state, thread.id)));
  });
  const orderById = new Map(members.map((thread) => [thread.id, orderOf(store.viewOf(thread.id))]));
  const points = switchPoints(members.map((thread) => ({ id: thread.id, updatedAt: thread.updatedAt, order: orderById.get(thread.id)!.map((item) => item.id) })));
  const mine = orderById.get(tab) ?? [];
  const switchers: Switchers = new Map();
  const place = (point: string | null, next: string | null, anchor: string | undefined) => {
    const groups = points.get(point);
    const at = groups?.findIndex((group) => group.next === next) ?? -1;
    if (anchor !== undefined && groups && at !== -1) switchers.set(anchor, { groups, mine: at, point });
  };
  mine.forEach((item, i) => place(mine[i - 1]?.id ?? null, item.id, item.id));
  // A view that ends at a point is a group of its own, shown under the point's reply.
  let end = mine.length - 1;
  while (end > 0 && mine[end]!.type === "tool.ended") end--;
  place(mine.at(-1)?.id ?? null, null, mine[end]?.id);
  return switchers;
}

// One result per chat state, shared by every switcher under it.
const cache = new Map<string, { events: ClientState["events"]; threads: ClientState["threads"]; result: Switchers }>();
export function switchersOf(store: Store, tab: string): Switchers {
  const { events, threads } = store.get();
  const known = cache.get(tab);
  if (known && known.events === events && known.threads === threads) return known.result;
  const result = compute(store, tab);
  cache.set(tab, { events, threads, result });
  return result;
}

export function BranchSwitcher({ event }: EventActionProps) {
  const store = useStore();
  const tab = useContext(TabThreadContext) ?? event.thread;
  const chat = store.get().threads.get(tab)?.chat ?? tab;
  const subscribe = (fn: () => void) => {
    const unsubscribes = [store.subscribe(`thread:${tab}`, fn), store.subscribe(`chat:${chat}`, fn)];
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
  const snapshot = () => switchersOf(store, tab);
  const found = useSyncExternalStore(subscribe, snapshot, snapshot).get(event.id);
  if (!found) return null;

  const { groups, mine } = found;
  const show = (at: number) => openThreadFrom({ from: tab, thread: groups[at]!.threads[0]!.id, beside: false });
  const titleOf = (at: number) => store.get().threads.get(groups[at]!.threads[0]!.id)?.title;
  return (
    <div className="branch-switcher">
      <button aria-label="Previous branch" title={mine > 0 ? titleOf(mine - 1) : undefined} disabled={mine === 0} onClick={() => show(mine - 1)}>‹</button>
      <span>{mine + 1} / {groups.length}</span>
      <button aria-label="Next branch" title={mine < groups.length - 1 ? titleOf(mine + 1) : undefined} disabled={mine === groups.length - 1} onClick={() => show(mine + 1)}>›</button>
    </div>
  );
}
