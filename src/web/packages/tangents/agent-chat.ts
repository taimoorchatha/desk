// A chat on an agent keeps its own history, so desk can't branch a side
// question or subtask from it (docs/spec/acp.md, decision 9): the page offers
// none, and the routes still refuse (src/http/branches.ts).
import { useSyncExternalStore } from "react";
import { agentOfChat } from "../../models.ts";
import type { Store } from "../../store.ts";

const agentOf = (store: Store, thread: string) => agentOfChat(store.get().events.get(thread) ?? []);

// The words a command answers with in place of a request the server would refuse.
export function agentChatRefusal(store: Store, thread: string): string | undefined {
  const agent = agentOf(store, thread);
  return agent && `This chat runs on ${agent}, which keeps its own history, so it can't take a side question or subtask.`;
}

// A string snapshot, so another event of this chat doesn't re-render the caller.
export function useAgentOfChat(store: Store, thread: string): string | undefined {
  const snapshot = () => agentOf(store, thread);
  return useSyncExternalStore((fn) => store.subscribe(`thread:${thread}`, fn), snapshot, snapshot);
}
