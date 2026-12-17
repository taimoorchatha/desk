// A chat's tangents: its side questions (/btw) and the subtasks started from
// it. Both are threads that fork the chat, found from the thread list.
import { branchOf } from "../../../branches/view.ts";
import type { EventData, StoredEvent, ThreadSummary } from "../../../types.ts";
import type { Store } from "../../store.ts";

export type TopicKind = "btw" | "subtask";
export type Topic = { thread: ThreadSummary; kind: TopicKind };

function kindOf(summary: ThreadSummary, own: StoredEvent[] | undefined): TopicKind | undefined {
  if (summary.kind === "btw") return "btw";
  return branchOf(own ?? [])?.how === "subtask" ? "subtask" : undefined;
}

// The chat a topic works for. A subtask continued from a side question works
// for the thread that question was asked in.
export function homeOf(threads: Map<string, ThreadSummary>, summary: ThreadSummary): string | undefined {
  const parent = threads.get(summary.branchFrom ?? "");
  return parent?.kind === "btw" ? parent.branchFrom : summary.branchFrom;
}

// The topics of `thread`, oldest first: the open ones, or the discarded ones.
export function topicsOf(store: Store, thread: string, discarded = false): Topic[] {
  const { threads, events } = store.get();
  const topics: Topic[] = [];
  for (const summary of threads.values()) {
    if (Boolean(summary.archived) !== discarded) continue;
    const kind = kindOf(summary, events.get(summary.id));
    if (kind && homeOf(threads, summary) === thread) topics.push({ thread: summary, kind });
  }
  return topics.sort((a, b) => a.thread.id.localeCompare(b.thread.id));
}

// "answering" until the first execution ends; a restart's cut leaves it
// answering, since a side question has no tools and so answers again.
export type TopicState = "answering" | "answered" | "stopped" | "failed";

export function stateOf(summary: ThreadSummary, own: StoredEvent[]): TopicState {
  if (summary.running) return "answering";
  const ended = own.findLast((event) => event.type === "execution.ended")?.data as EventData["execution.ended"] | undefined;
  if (!ended || ended.outcome === "cut") return "answering";
  if (ended.outcome === "done" && ended.error === undefined) return "answered";
  return ended.outcome === "stopped" ? "stopped" : "failed";
}

export function failureOf(own: StoredEvent[]): string {
  const ended = own.findLast((event) => event.type === "execution.ended")?.data as EventData["execution.ended"] | undefined;
  return ended?.error ?? "desk couldn't finish the answer.";
}

export type Turn = { id: string; who: "you" | "desk"; text: string };

// What the topic said, in order: the owner's questions and the model's words.
export function turnsOf(own: StoredEvent[]): Turn[] {
  const turns: Turn[] = [];
  for (const event of own) {
    if (event.type === "msg.user") {
      const data = event.data as EventData["msg.user"];
      if (!data.from) turns.push({ id: event.id, who: "you", text: data.text });
    }
    if (event.type !== "msg.assistant") continue;
    const content = (event.data as EventData["msg.assistant"]).content;
    const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n");
    if (text) turns.push({ id: event.id, who: "desk", text });
  }
  return turns;
}

function tokens(count: number): string {
  return count < 1000 ? String(count) : `${(count / 1000).toFixed(1)}k`;
}

// What the last execution cost, every step of it, as the chat's own line counts it.
// The cached figure is what makes a side question cheap, so it is shown.
export function usageLine(own: StoredEvent[]): string {
  const last = own.findLast((event) => event.type === "msg.assistant");
  if (!last) return "";
  const executionId = (last.data as EventData["msg.assistant"]).executionId;
  const total = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  for (const event of own) {
    if (event.type !== "msg.assistant") continue;
    const reply = event.data as EventData["msg.assistant"];
    if (reply.executionId !== executionId) continue;
    total.input += reply.usage.input;
    total.cacheWrite += reply.usage.cacheWrite;
    total.cacheRead += reply.usage.cacheRead;
    total.output += reply.usage.output;
  }
  return `${tokens(total.input + total.cacheWrite)} new · ${tokens(total.cacheRead)} cached · ${tokens(total.output)} out`;
}

// The asks of the owner still waiting in the thread.
export function pendingAsks(own: StoredEvent[]): StoredEvent[] {
  const answered = new Set(own.filter((event) => event.type === "perm.answered").map((event) => (event.data as EventData["perm.answered"]).askId));
  return own.filter((event) => event.type === "perm.asked" && !answered.has((event.data as EventData["perm.asked"]).askId));
}

// A subtask's result goes back as a message to its chat that names the call
// "result-<execution>", for the execution of its last reply with words, as the
// server picks it; a later execution's result has not gone until it is sent.
function isResultSent(store: Store, topic: Topic): boolean {
  const { threads, events } = store.get();
  const own = events.get(topic.thread.id) ?? [];
  const hasText = (event: StoredEvent) => event.type === "msg.assistant" && (event.data as EventData["msg.assistant"]).content.some((block) => block.type === "text" && block.text !== "");
  const lastWithText = own.findLast(hasText);
  if (!lastWithText) return false;
  const call = `result-${(lastWithText.data as EventData["msg.assistant"]).executionId}`;
  const home = events.get(homeOf(threads, topic.thread) ?? "") ?? [];
  const isThisResult = (event: StoredEvent) => {
    const from = (event.data as EventData["peer.pending"]).from;
    return event.type === "peer.pending" && from.thread === topic.thread.id && from.call === call;
  };
  return home.some(isThisResult);
}

// What the owner reads after a topic's title: a question is "answering",
// "answered", "stopped" or "failed"; a subtask is "working", "! needs you",
// "done", "result sent", "stopped" or "failed".
export function statusOf(store: Store, topic: Topic): string {
  const own = store.get().events.get(topic.thread.id) ?? [];
  const state = stateOf(topic.thread, own);
  if (topic.kind === "btw") return state;
  if (state === "stopped" || state === "failed") return state;
  if (state === "answering") return pendingAsks(own).length > 0 ? "! needs you" : "working";
  return isResultSent(store, topic) ? "result sent" : "done";
}
