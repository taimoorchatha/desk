// /btw and /subtask, typed in the composer or run from the palette. Each posts
// to its own route, so the words never reach the chat's own history.
import type { BtwQuote } from "../../../types.ts";
import { postJson } from "../../api.ts";
import type { Command, CommandContext } from "../../slots.tsx";
import { agentChatRefusal } from "./agent-chat.ts";
import { showPanel } from "./state.ts";
import { topicsOf } from "./topics.ts";

const NO_THREAD = "Open a chat first.";

// Sending the same words again after a failure reuses the clientId, so a
// request that did reach desk starts one topic, not two.
let unsent: { key: string; clientId: string } | null = null;

export function clientIdFor(key: string): string {
  if (unsent?.key !== key) unsent = { key, clientId: crypto.randomUUID() };
  return unsent.clientId;
}

export function forgetUnsent(): void {
  unsent = null;
}

export async function startTopic(route: "btw" | "subtask", thread: string, text: string, quote?: BtwQuote): Promise<void> {
  const clientId = clientIdFor(`${route}:${thread}:${text}:${JSON.stringify(quote ?? null)}`);
  const started = await postJson(`/api/threads/${thread}/${route}`, { text, clientId, quote });
  forgetUnsent();
  // The caret stays where it was, in the composer: the owner keeps talking to the chat.
  showPanel(thread, { topic: started.thread, quote: undefined });
}

const btw: Command = {
  id: "tangents.btw",
  title: "Ask on the side",
  slash: "btw",
  ask: "What do you want to ask on the side?",
  run: async ({ store, thread }: CommandContext, args) => {
    if (!thread) return NO_THREAD;
    const refusal = agentChatRefusal(store, thread);
    if (refusal) return refusal;
    const question = args.trim();
    if (question) return startTopic("btw", thread, question);
    const newest = topicsOf(store, thread).at(-1);
    if (!newest) return "Type /btw and a question to ask on the side.";
    showPanel(thread, { topic: newest.thread.id });
  },
};

const subtask: Command = {
  id: "tangents.subtask",
  title: "Work on the side",
  slash: "subtask",
  ask: "What should the subtask do?",
  run: async ({ store, thread }: CommandContext, args) => {
    if (!thread) return NO_THREAD;
    const refusal = agentChatRefusal(store, thread);
    if (refusal) return refusal;
    const task = args.trim();
    if (!task) return "Type /subtask and a task to run it in a branch beside this chat.";
    return startTopic("subtask", thread, task);
  },
};

export const tangentCommands = [btw, subtask];
