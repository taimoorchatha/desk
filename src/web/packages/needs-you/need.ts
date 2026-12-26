// What a chat needs from the owner right now, read from its log (issue #140):
// an unanswered approval card, or else what its model or agent said in its
// newest needs_you call, until the owner writes in the chat, the chat starts
// working again or the call takes it back. Every "needs you" mark in desk
// reads this one answer.
import type { EventData, OwnerNeed, StoredEvent } from "../../../types.ts";

// event: the id of the event that opened it, so a new ask is told from an old one.
export type Need = { kind: OwnerNeed; next: string; event: string };

// Desk's own messages, a task or another chat's, always carry `from`, so a
// message without it is the owner writing in the chat.
const isOwnersMessage = (event: StoredEvent) => event.type === "msg.user" && !(event.data as EventData["msg.user"]).from;

// Remembered per event list and its length: once synced the store makes a
// new array whenever the thread gains an event, but before that it fills the
// same array in place.
const needs = new WeakMap<StoredEvent[], { length: number; need: Need | null }>();

// An open card wins over a typed need, however old: the reply waits on it.
export function needOf(events: StoredEvent[] | undefined): Need | null {
  if (!events) return null;
  const known = needs.get(events);
  if (known?.length === events.length) return known.need;
  const answered = new Set<string>();
  let typed: Need | null = null;
  let isTypedSettled = false;
  let need: Need | null = null;
  for (const event of events.toReversed()) {
    if (event.type === "perm.answered") answered.add((event.data as EventData["perm.answered"]).askId);
    const asked = event.data as EventData["perm.asked"];
    const isOpenAsk = event.type === "perm.asked" && !answered.has(asked.askId);
    if (isOpenAsk) {
      need = { kind: "approval", next: `Allow ${asked.tool}?`, event: event.id };
      break;
    }
    if (isTypedSettled) continue;
    if (isOwnersMessage(event)) isTypedSettled = true;
    // The owner may have answered while the call's reply still ran: that
    // message queues, so it is older than the call, and the next execution
    // brings it to the model. A model that still needs the owner says so again.
    if (event.type === "execution.started") isTypedSettled = true;
    if (event.type !== "needs.you") continue;
    isTypedSettled = true;
    const said = event.data as EventData["needs.you"];
    if (said.need !== "none") typed = { kind: said.need, next: said.next, event: event.id };
  }
  need ??= typed;
  needs.set(events, { length: events.length, need });
  return need;
}
