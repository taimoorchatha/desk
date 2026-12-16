import type { Delivery } from "../types.ts";

type Key = { key: string; shiftKey: boolean; altKey: boolean; isComposing: boolean; coarsePointer?: boolean };

// Enter sends; while a reply runs, it steers that reply at its next step.
// Alt+Enter queues the message until the running reply ends.
export function deliveryForKey(key: Key): Delivery | null {
  // A touch keyboard has no Shift+Enter, so there Enter makes a new line and the Send button sends.
  if (key.coarsePointer) return null;
  // isComposing: Enter that confirms an IME candidate must not send.
  const isSend = key.key === "Enter" && !key.shiftKey && !key.isComposing;
  if (!isSend) return null;
  return key.altKey ? "queue" : "steer";
}
