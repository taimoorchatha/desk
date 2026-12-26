// What a chat needs from the owner right now, read from its log (issue #140):
// an unanswered approval card, or else what its model or agent said in its
// newest needs_you call, until the owner writes in the chat, the chat starts
// working again or the call takes it back. Every "needs you" mark in desk
// reads this one answer: needOf for one thread, chatNeed for a chat's row,
// which also reads the chat's branches.
import type { EventData, OwnerNeed, StoredEvent, ThreadSummary } from "../../../types.ts";

// event: the id of the event that opened it, so a new ask is told from an old one.
export type Need = { kind: OwnerNeed; next: string; event: string };

// Desk's own messages, a task or another chat's, always carry `from`, so a
// message without it is the owner writing in the chat.
const isOwnersMessage = (event: StoredEvent) => event.type === "msg.user" && !(event.data as EventData["msg.user"]).from;

// What one thread's log says. typedAt and ownerAt are event clocks ("" for
// none), so a chat can weigh one branch's need against the owner writing in another.
type Read = { length: number; card: Need | null; typed: Need | null; typedAt: string; ownerAt: string };

// Remembered per event list and its length: once synced the store makes a
// new array whenever the thread gains an event, but before that it fills the
// same array in place.
const reads = new WeakMap<StoredEvent[], Read>();

function readOf(events: StoredEvent[]): Read {
  const known = reads.get(events);
  if (known?.length === events.length) return known;
  const read: Read = { length: events.length, card: null, typed: null, typedAt: "", ownerAt: "" };
  const answered = new Set<string>();
  let isTypedSettled = false;
  for (const event of events.toReversed()) {
    if (event.type === "perm.answered") answered.add((event.data as EventData["perm.answered"]).askId);
    const asked = event.data as EventData["perm.asked"];
    const isOpenAsk = event.type === "perm.asked" && !answered.has(asked.askId);
    // An open card wins over a typed need, however old: the reply waits on it.
    if (isOpenAsk) {
      read.card = { kind: "approval", next: `Allow ${asked.tool}?`, event: event.id };
      break;
    }
    if (isOwnersMessage(event) && read.ownerAt === "") read.ownerAt = event.at;
    if (isTypedSettled) continue;
    if (isOwnersMessage(event)) isTypedSettled = true;
    // The owner may have answered while the call's reply still ran: that
    // message queues, so it is older than the call, and the next execution
    // brings it to the model. A model that still needs the owner says so again.
    if (event.type === "execution.started") isTypedSettled = true;
    if (event.type !== "needs.you") continue;
    isTypedSettled = true;
    const said = event.data as EventData["needs.you"];
    if (said.need === "none") continue;
    read.typed = { kind: said.need, next: said.next, event: event.id };
    read.typedAt = event.at;
  }
  reads.set(events, read);
  return read;
}

export function needOf(events: StoredEvent[] | undefined): Need | null {
  if (!events) return null;
  const read = readOf(events);
  return read.card ?? read.typed;
}

// What a chat needs across its threads (the chat and its branches): an open
// card in any of them, else the newest typed need, unless the owner has
// written in any of them since, as after a Retry or an Edit into a branch.
export function chatNeedOf(lists: (StoredEvent[] | undefined)[]): Need | null {
  const read = lists.flatMap((events) => (events ? [readOf(events)] : []));
  const card = read.find((each) => each.card !== null)?.card;
  if (card) return card;
  let newest: Read | undefined;
  for (const each of read) {
    const isNewer = each.typed !== null && (newest === undefined || each.typedAt > newest.typedAt);
    if (isNewer) newest = each;
  }
  if (!newest) return null;
  const typedAt = newest.typedAt;
  const isAnswered = read.some((each) => each.ownerAt > typedAt);
  return isAnswered ? null : newest.typed;
}

// Each chat's unarchived branches and side questions, built once per threads
// map, which the store replaces whenever a summary changes.
const branchIndex = new WeakMap<Map<string, ThreadSummary>, Map<string, string[]>>();

function branchesOf(threads: Map<string, ThreadSummary>, chat: string): string[] {
  let index = branchIndex.get(threads);
  if (!index) {
    index = new Map();
    for (const thread of threads.values()) {
      const isBranch = thread.chat !== undefined && thread.chat !== thread.id;
      if (!isBranch || thread.archived) continue;
      const known = index.get(thread.chat!);
      if (known) known.push(thread.id);
      else index.set(thread.chat!, [thread.id]);
    }
    branchIndex.set(threads, index);
  }
  return index.get(chat) ?? [];
}

// The one need a chat's row and the "Needs you (N)" count both read.
export function chatNeed(state: { threads: Map<string, ThreadSummary>; events: Map<string, StoredEvent[]> }, chat: string): Need | null {
  const ids = [chat, ...branchesOf(state.threads, chat)];
  return chatNeedOf(ids.map((id) => state.events.get(id)));
}
