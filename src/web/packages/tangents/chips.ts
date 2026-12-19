// The one muted line a topic leaves in the chat's timeline, at the item it
// forked after. Derived from the topics' own threads, so it is still there
// after a reload.
import { branchOf } from "../../../branches/view.ts";
import { replyText } from "../../../llm/content.ts";
import { conversationOrder } from "../../../loop/request.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { threadLabel, type ClientState, type Store } from "../../store.ts";
import { quoteOf, shortQuote } from "./quote.ts";
import { statusOf, topicsOf, type Topic } from "./topics.ts";

// A click on a chip opens the topic's panel, or for a question that was
// continued, the branch that carries it on.
export type Chip = { label: string; topic?: string; branch?: string };

// A chat draws event actions under a message with words, not under a step that only calls tools.
function isDrawn(item: StoredEvent): boolean {
  if (item.type === "msg.user") return !(item.data as EventData["msg.user"]).from;
  if (item.type !== "msg.assistant") return false;
  return replyText((item.data as EventData["msg.assistant"]).content) !== "";
}

// Where the chip is drawn: its item, or when that draws nothing, the next
// item that does (the last one, if none follows).
function anchorOf(order: StoredEvent[], after: string | null | undefined): string | undefined {
  const drawn = order.filter(isDrawn);
  const from = order.findIndex((item) => item.id === after);
  if (from === -1) return undefined;
  return (order.slice(from).find(isDrawn) ?? drawn.at(-1))?.id;
}

function chipFor(state: ClientState, topic: Topic, status: string): Chip {
  const title = threadLabel(state, topic.thread.id);
  const quote = topic.kind === "btw" ? quoteOf(state.events.get(topic.thread.id) ?? []) : undefined;
  const what = topic.kind === "btw" ? "By the way" : "Subtask";
  const about = quote ? ` on “${shortQuote(quote.text)}”` : "";
  return { label: `${what}${about}: ${title} · ${status}`, topic: topic.thread.id };
}

function compute(store: Store, tab: string): Map<string, Chip[]> {
  const state = store.get();
  const chips = new Map<string, Chip[]>();
  const open = topicsOf(store, tab);
  const discarded = topicsOf(store, tab, true);
  // Most chats have no topic, and then the timeline isn't walked at all.
  if (open.length + discarded.length === 0) return chips;
  const order = conversationOrder(store.viewOf(tab));
  const add = (after: string | null | undefined, chip: Chip) => {
    const anchor = anchorOf(order, after);
    if (anchor) chips.set(anchor, [...(chips.get(anchor) ?? []), chip]);
  };
  for (const topic of open) {
    // A subtask continued from a question forked the question's thread: it sits where the question sat.
    const parent = state.threads.get(topic.thread.branchFrom ?? "");
    const forkedAt = parent?.kind === "btw" ? parent.branchAfter : topic.thread.branchAfter;
    // A question about part of a message sits under that message.
    const quoted = quoteOf(state.events.get(topic.thread.id) ?? [])?.event;
    const isQuoteShown = quoted !== undefined && order.some((item) => item.id === quoted);
    add(isQuoteShown ? quoted : forkedAt, chipFor(state, topic, statusOf(store, topic)));
  }
  // A question carried on as a branch is archived; its chip points at the branch.
  for (const question of discarded) {
    const carried = [...state.threads.values()].find((each) => each.branchFrom === question.thread.id && branchOf(state.events.get(each.id) ?? [])?.how === "promote");
    if (!carried || question.kind !== "btw") continue;
    const label = `By the way: ${threadLabel(state, question.thread.id)} · continued as branch "${threadLabel(state, carried.id)}"`;
    add(question.thread.branchAfter, { label, branch: carried.id });
  }
  return chips;
}

// One result per state of the chat, shared by every row that asks for its chips.
const cache = new Map<string, { events: ClientState["events"]; threads: ClientState["threads"]; chips: Map<string, Chip[]> }>();

export function chipsAt(store: Store, tab: string, item: string): Chip[] {
  const { events, threads } = store.get();
  let known = cache.get(tab);
  if (known?.events !== events || known.threads !== threads) {
    known = { events, threads, chips: compute(store, tab) };
    cache.set(tab, known);
  }
  return known.chips.get(item) ?? [];
}
