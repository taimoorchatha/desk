// The folder a thread works in, folded from its events. Pure, with no Bun
// APIs, so the page can use it too; the server reads the threads row instead.
import { threadOrder } from "../loop/order.ts";
import type { EventData, StoredEvent } from "../types.ts";

// thread.created's folder, unless a later move says otherwise. Undefined for
// a thread from before M2, which has none.
export function currentWorkspace(logEvents: StoredEvent[]): string | undefined {
  let workspace: string | undefined;
  for (const event of threadOrder(logEvents)) {
    if (event.type === "thread.created") workspace = (event.data as EventData["thread.created"]).workspace;
    if (event.type === "thread.workspace_changed") workspace = (event.data as EventData["thread.workspace_changed"]).workspace;
  }
  return workspace;
}

// The events after the thread's latest move, or all of them. What was allowed
// "always" before a move was allowed in the old folder, so it stops there.
export function sinceWorkspaceChange(logEvents: StoredEvent[]): StoredEvent[] {
  const events = threadOrder(logEvents);
  const lastMove = events.findLastIndex((event) => event.type === "thread.workspace_changed");
  return lastMove === -1 ? events : events.slice(lastMove + 1);
}
