// What in a thread's conversation the model hasn't answered yet: what the
// reply loop asks when an execution ends, to decide whether another starts.
// Pure functions of a thread's view.
import type { StoredEvent } from "../types.ts";
import { isBefore } from "./order.ts";
import { conversationOrder } from "./request.ts";

// True when the conversation ends with something the model hasn't answered. A
// queued message still waiting for its execution isn't in the order yet.
export function needsReply(events: StoredEvent[]): boolean {
  const last = conversationOrder(events).at(-1);
  return last?.type === "msg.user" || last?.type === "tool.ended";
}

// True when the conversation ends with a user message stored after this
// execution started, which none of its requests could have held.
export function endsWithMessageSince(events: StoredEvent[], executionId: string): boolean {
  const started = events.find((event) => event.type === "execution.started" && (event.data as { executionId: string }).executionId === executionId);
  const last = conversationOrder(events).at(-1);
  if (!started || last?.type !== "msg.user") return false;
  return isBefore(started, last);
}
