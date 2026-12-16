import type { Delivery } from "../types.ts";

// Enter sends; while a reply runs, it steers that reply at its next step.
// Alt+Enter queues the message until the running reply ends.
export function deliveryForKey(key: { key: string; shiftKey: boolean; altKey: boolean; isComposing: boolean }): Delivery | null {
  // isComposing: Enter that confirms an IME candidate must not send.
  const isSend = key.key === "Enter" && !key.shiftKey && !key.isComposing;
  if (!isSend) return null;
  return key.altKey ? "queue" : "steer";
}
