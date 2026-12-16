// One thread's chat: its messages in the order the model saw them, the reply
// being written, and the composer.
import { conversationOrder } from "../../../loop/request.ts";
import type { StoredEvent } from "../../../types.ts";

// Messages appear in the order the model saw them. Any other event follows the
// newest reply of its execution logged before it, so a notice stays with its
// reply; without one it follows everything logged before it. That is the
// earlier-logged event shown last, not the one logged last, because a reply can
// be shown above a message logged before it. Events that conversationOrder
// leaves out (such as a queued message) also land by log position.
export function displayOrder(events: StoredEvent[]): StoredEvent[] {
  const ordered = conversationOrder(events);
  const shownAt = new Map(ordered.map((event, index) => [event.id, index]));
  const leading: StoredEvent[] = [];
  const following = new Map<string, StoredEvent[]>();
  const newestReplyByExecution = new Map<string, string>();
  let lastShownIndex = -1;

  for (const event of events) {
    const executionId = (event.data as { executionId?: string } | null)?.executionId;
    const index = shownAt.get(event.id);
    if (index !== undefined) {
      lastShownIndex = Math.max(lastShownIndex, index);
      if (event.type === "msg.assistant" && executionId) newestReplyByExecution.set(executionId, event.id);
      continue;
    }
    const reply = executionId ? newestReplyByExecution.get(executionId) : undefined;
    const anchor = reply ?? ordered[lastShownIndex]?.id;
    if (!anchor) {
      leading.push(event);
      continue;
    }
    const after = following.get(anchor) ?? [];
    after.push(event);
    following.set(anchor, after);
  }
  return [...leading, ...ordered.flatMap((event) => [event, ...(following.get(event.id) ?? [])])];
}
