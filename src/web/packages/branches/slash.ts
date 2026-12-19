// pi's /tree and /fork, typed in the composer or run from the palette. /tree
// opens the branch tree and /fork branches from the chat's last message.
import { conversationOrder } from "../../../loop/request.ts";
import { postJson } from "../../api.ts";
import type { Command, CommandContext, Keybinding } from "../../slots.tsx";
import { openThreadFrom } from "../../store.ts";
import { showTree } from "./bar.tsx";

const NO_THREAD = "Open a chat first.";
const NOTHING_TO_FORK = "Send a message first, then /fork branches from it.";

// Sending the same words again after a failure reuses the ids, so a request
// that did reach desk makes one branch and one message, not two.
let unsent: { key: string; branchId: string; messageId: string } | null = null;

function idsFor(key: string) {
  if (unsent?.key !== key) unsent = { key, branchId: crypto.randomUUID(), messageId: crypto.randomUUID() };
  return unsent;
}

const tree: Command = {
  id: "branches.jump",
  title: "Jump to a branch",
  slash: "tree",
  run: async ({ thread }: CommandContext) => {
    if (!thread) return NO_THREAD;
    showTree(thread);
  },
};

const fork: Command = {
  id: "branches.fork",
  title: "Branch from the last message",
  slash: "fork",
  ask: "First message for the new branch (empty to just branch)",
  run: async ({ store, thread }: CommandContext, args) => {
    if (!thread) return NO_THREAD;
    const last = conversationOrder(store.viewOf(thread)).findLast((item) => item.type === "msg.user" || item.type === "msg.assistant");
    if (!last) return NOTHING_TO_FORK;
    const first = args.trim();
    const ids = idsFor(`${thread}:${last.id}:${first}`);
    const made = await postJson(`/api/threads/${thread}/branch`, { at: last.id, how: "after", clientId: ids.branchId });
    if (first) await postJson(`/api/threads/${made.thread}/messages`, { text: first, clientId: ids.messageId });
    unsent = null;
    openThreadFrom({ from: thread, thread: made.thread, beside: false });
  },
};

export const slashCommands: Command[] = [tree, fork];
// Alt+B toggles the tree; these two open it and fork, each rebindable.
export const slashKeys: Keybinding[] = [
  { keys: "Alt+T", command: tree.id, inInputs: true, winsOnMac: true },
  { keys: "Alt+F", command: fork.id, inInputs: true, winsOnMac: true },
];
