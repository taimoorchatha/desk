// What the tab, the tree and the switcher call a branch and say about where it
// forked. Read live from the events they quote, never stored, so redacting a
// message blanks every place that quotes it.
import { useSyncExternalStore } from "react";
import { branchOf } from "../branches/view.ts";
import type { EventData, StoredEvent } from "../types.ts";
import { DEFAULT_TITLE, threadLabel, type Store } from "./store.ts";

const SNIPPET_LENGTH = 24;

function snippet(event: StoredEvent): string {
  const text = event.type === "msg.user" ? (event.data as EventData["msg.user"]).text : replyText(event);
  return text.length > SNIPPET_LENGTH ? `${text.slice(0, SNIPPET_LENGTH)}…` : text;
}

function replyText(event: StoredEvent): string {
  const { content } = event.data as EventData["msg.assistant"];
  return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ");
}

// The item a branch forked after, as its parent's view holds it.
function quotedBy(store: Store, thread: string): StoredEvent | undefined {
  const branch = branchOf(store.get().events.get(thread) ?? []);
  return branch && store.viewOf(branch.from).find((event) => event.id === branch.after);
}

// Until a message names it, a branch is told apart by how it started.
export function branchLabel(store: Store, thread: string): string {
  const label = threadLabel(store.get(), thread) ?? "";
  if (label !== DEFAULT_TITLE) return label;
  const how = branchOf(store.get().events.get(thread) ?? [])?.how;
  if (how === "edit") return "Edited: (not sent)";
  const quoted = quotedBy(store, thread);
  if (how === "after" && quoted?.type === "msg.user") return `Retry: ${snippet(quoted)}`;
  return "New branch";
}

export function originOf(store: Store, thread: string): string {
  const branch = branchOf(store.get().events.get(thread) ?? []);
  if (branch?.how === "edit") return "from your message (edited)";
  const quoted = quotedBy(store, thread);
  if (quoted?.type === "msg.assistant") return `from desk's reply "${snippet(quoted)}"`;
  if (quoted?.type !== "msg.user") return "";
  const isOwners = !(quoted.data as EventData["msg.user"]).from;
  return isOwners ? `from your message "${snippet(quoted)}"` : "from another chat's message";
}

const TAB_LENGTH = 40;

// A long label keeps both ends, since the branch's name is at the end.
function middleOut(text: string): string {
  if (text.length <= TAB_LENGTH) return text;
  const side = (TAB_LENGTH - 1) / 2;
  return `${text.slice(0, Math.floor(side))}…${text.slice(-Math.ceil(side))}`;
}

// "<chat title> ⑂ <branch title>" for a branch, the chat's title for the
// first thread; undefined while this browser doesn't know the thread.
export function tabLabel(store: Store, thread: string): string | undefined {
  const state = store.get();
  const chat = state.threads.get(thread)?.chat;
  if (!chat || chat === thread) return threadLabel(state, thread);
  return `${threadLabel(state, chat) ?? ""} ⑂ ${branchLabel(store, thread)}`;
}

// Re-renders for its own thread and its chat only, and only when the text changes.
export function useTabLabel(store: Store, thread: string): { shown: string; full: string } | undefined {
  const chat = store.get().threads.get(thread)?.chat ?? thread;
  const subscribe = (fn: () => void) => {
    const unsubscribes = [store.subscribe(`thread:${thread}`, fn), store.subscribe(`chat:${chat}`, fn)];
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
  const snapshot = () => tabLabel(store, thread);
  const full = useSyncExternalStore(subscribe, snapshot, snapshot);
  return full === undefined ? undefined : { shown: middleOut(full), full };
}

// The same name the tab and the tree use, for the divider where a branch starts.
export function useBranchLabel(store: Store, thread: string): string {
  const chat = store.get().threads.get(thread)?.chat ?? thread;
  const subscribe = (fn: () => void) => {
    const unsubscribes = [store.subscribe(`thread:${thread}`, fn), store.subscribe(`chat:${chat}`, fn)];
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
  const snapshot = () => branchLabel(store, thread);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
