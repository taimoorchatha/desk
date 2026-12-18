// Under the first message after a point where the chat's branches part: "‹ 2 / 3 ›".
// Stepping shows the previous or next alternative in this tab.
import { useContext, useEffect, useRef, useSyncExternalStore } from "react";
import { branchOf } from "../../../branches/view.ts";
import { switchPoints, type Group } from "../../../branches/tree.ts";
import { replyText } from "../../../llm/content.ts";
import { conversationOrder } from "../../../loop/request.ts";
import type { EventData, StoredEvent, ThreadSummary } from "../../../types.ts";
import type { EventActionProps } from "../../slots.tsx";
import { openThreadFrom, TabThreadContext, useStore, type ClientState, type Store } from "../../store.ts";

// `point` is the item the branches part after, null for the start.
export type Switcher = { groups: Group[]; mine: number; point: string | null };
type Switchers = Map<string, Switcher>;

// Each thread's conversation items and their ids; a view keeps its identity until it changes.
type Order = { items: StoredEvent[]; ids: string[] };
const orders = new WeakMap<StoredEvent[], Order>();
function orderOf(view: StoredEvent[]): Order {
  const known = orders.get(view);
  if (known) return known;
  const items = conversationOrder(view);
  const order = { items, ids: items.map((item) => item.id) };
  orders.set(view, order);
  return order;
}

// A branch made to edit a message isn't an alternative until it has one.
function isUnsentEdit(state: ClientState, thread: string): boolean {
  const own = state.events.get(thread) ?? [];
  return branchOf(own)?.how === "edit" && !own.some((event) => event.type === "msg.user");
}

// Whether the chat draws event actions under the item: a step that only calls
// tools draws nothing, and the timeline's line isn't an action row.
function isDrawn(item: StoredEvent): boolean {
  if (item.type === "msg.user") return !(item.data as EventData["msg.user"]).from;
  if (item.type !== "msg.assistant") return false;
  return replyText((item.data as EventData["msg.assistant"]).content) !== "";
}

// The threads that count as alternatives for the chat of `tab`: archived branches,
// side questions and unsent edits don't, except the tab itself.
type Member = { id: string; updatedAt: string; view: StoredEvent[] };
function membersOf(store: Store, tab: string): Member[] {
  const state = store.get();
  const chat = state.threads.get(tab)?.chat ?? tab;
  const isMember = (thread: ThreadSummary) => {
    const isOfChat = (thread.chat ?? thread.id) === chat && thread.kind !== "btw";
    return isOfChat && (thread.id === tab || (!thread.archived && !isUnsentEdit(state, thread.id)));
  };
  return [...state.threads.values()].filter(isMember).map((thread) => ({ id: thread.id, updatedAt: thread.updatedAt, view: store.viewOf(thread.id) }));
}

// The event each switcher sits under, with the alternatives and which one this tab shows.
function compute(members: Member[], tab: string): Switchers {
  const points = switchPoints(members.map((member) => ({ id: member.id, updatedAt: member.updatedAt, order: orderOf(member.view).ids })));
  const mine = orderOf(members.find((member) => member.id === tab)?.view ?? []).items;
  const switchers: Switchers = new Map();
  const place = (point: string | null, next: string | null, anchor: string | undefined) => {
    const groups = points.get(point);
    const at = groups?.findIndex((group) => group.next === next) ?? -1;
    if (anchor !== undefined && groups && at !== -1) switchers.set(anchor, { groups, mine: at, point });
  };
  // An item that draws nothing hands its switcher to the next one that does, so it is always seen.
  let drawnFrom: string | undefined;
  const anchors = mine.map(() => drawnFrom);
  for (let i = mine.length - 1; i >= 0; i--) {
    if (isDrawn(mine[i]!)) drawnFrom = mine[i]!.id;
    anchors[i] = drawnFrom;
  }
  mine.forEach((item, i) => place(mine[i - 1]?.id ?? null, item.id, anchors[i]));
  // A view that ends at a point is a group of its own, shown under the point's reply.
  let end = mine.length - 1;
  while (end > 0 && !isDrawn(mine[end]!)) end--;
  place(mine.at(-1)?.id ?? null, null, mine[end]?.id);
  return switchers;
}

function isSameMembers(a: Member[], b: Member[]): boolean {
  return a.length === b.length && a.every((member, i) => member.id === b[i]!.id && member.view === b[i]!.view && member.updatedAt === b[i]!.updatedAt);
}

// One result per chat state, shared by every switcher under it. An event in another
// chat, or one that changes no member's view, finds its members the same and keeps it.
type Known = { events: ClientState["events"]; threads: ClientState["threads"]; members: Member[]; result: Switchers };
const cache = new Map<string, Known>();
export function switchersOf(store: Store, tab: string): Switchers {
  const { events, threads } = store.get();
  const known = cache.get(tab);
  if (known && known.events === events && known.threads === threads) return known.result;
  const members = membersOf(store, tab);
  const result = known && isSameMembers(known.members, members) ? known.result : compute(members, tab);
  cache.set(tab, { events, threads, members, result });
  return result;
}

// Where the switcher sat in its chat's scroll area when the owner stepped: the next
// thread opens scrolled to the bottom, so its switcher for the same point is put back there.
let keep: { thread: string; point: string | null; offset: number } | null = null;

function offsetOf(switcher: HTMLElement): number | null {
  const scroller = switcher.closest(".messages");
  return scroller ? switcher.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null;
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
  const element = useRef<HTMLDivElement>(null);
  const point = found?.point;
  useEffect(() => {
    const wanted = keep;
    const isStepTarget = found !== undefined && wanted?.thread === tab && wanted.point === point;
    if (!isStepTarget) return;
    keep = null;
    // After the chat's own jump to the bottom, which runs in this same commit.
    const timer = setTimeout(() => {
      const scroller = element.current?.closest(".messages");
      const moved = element.current ? offsetOf(element.current) : null;
      if (scroller && moved !== null) scroller.scrollTop += moved - wanted.offset;
    });
    return () => clearTimeout(timer);
  }, [tab, found !== undefined, point]);
  if (!found) return null;

  const { groups, mine } = found;
  const show = (at: number) => {
    const thread = groups[at]!.threads[0]!.id;
    const offset = element.current ? offsetOf(element.current) : null;
    keep = offset === null ? null : { thread, point: found.point, offset };
    openThreadFrom({ from: tab, thread, beside: false });
  };
  const titleOf = (at: number) => store.get().threads.get(groups[at]!.threads[0]!.id)?.title;
  return (
    <div className="branch-switcher" ref={element}>
      <button aria-label="Previous branch" title={mine > 0 ? titleOf(mine - 1) : undefined} disabled={mine === 0} onClick={() => show(mine - 1)}>‹</button>
      <span>{mine + 1} / {groups.length}</span>
      <button aria-label="Next branch" title={mine < groups.length - 1 ? titleOf(mine + 1) : undefined} disabled={mine === groups.length - 1} onClick={() => show(mine + 1)}>›</button>
    </div>
  );
}
