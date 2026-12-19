// What each running or waiting chat is doing, read from this page's copy of the
// log, joined with the server's numbers for it. Nothing here asks the server
// about reply state: reply.ts owns that, and the log already says it.
import type { Activity, ThreadUsage } from "../../../pool/activity.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { type ClientState, threadLabel } from "../../store.ts";
import { providerLabel } from "./format.ts";

export type ChatKind = "chat" | "subtask" | "btw";
export type ChatRow = {
  thread: string;
  label: string;
  kind: ChatKind;
  state: string;
  // The chat whose message this one is working on, when another chat sent it
  forChat?: string;
  model: string;
  provider: string;
  cores: number;
  memoryBytes: number;
  promptToday: number;
  outputToday: number;
  costToday: number | null;
  costMonth: number | null;
};
export type ServiceRow = { thread: string; label: string; command: string; runningMs: number; cores: number; memoryBytes: number };

type OpenCall = { title: string; kind: string; startedAt: number };

// One pass over the thread: its model and provider, and what is open now.
function readThread(events: StoredEvent[]) {
  let model = "";
  let provider = "anthropic";
  let kind: ChatKind = "chat";
  let peer: EventData["execution.started"]["peer"];
  const calls = new Map<string, OpenCall>();
  const asks = new Set<string>();
  for (const event of events) {
    const data = event.data as any;
    if (event.type === "thread.created") {
      model = data.model;
      provider = data.provider ?? provider;
      if (data.kind === "btw") kind = "btw";
      if (data.branch?.how === "subtask") kind = "subtask";
    }
    if (event.type === "thread.model_changed") model = data.model;
    if (event.type === "execution.started") peer = data.peer;
    if (event.type === "tool.started") calls.set(data.callId, { title: data.title, kind: data.kind, startedAt: Number(event.at.slice(0, 13)) });
    if (event.type === "tool.ended") calls.delete(data.callId);
    if (event.type === "perm.asked") asks.add(data.askId);
    if (event.type === "perm.answered") asks.delete(data.askId);
    if (event.type === "execution.ended") {
      peer = undefined;
      calls.clear();
    }
  }
  return { model, provider, kind, peer, calls, isAsking: asks.size > 0 };
}

function stateOf(read: ReturnType<typeof readThread>): string {
  if (read.isAsking) return "waiting for you";
  const command = [...read.calls.values()].find((call) => call.kind === "execute");
  if (command) return "running a command";
  if (read.calls.size > 0) return "running a tool";
  return "thinking";
}

function spentBy(usage: ThreadUsage[], thread: string) {
  const mine = usage.filter((row) => row.thread === thread);
  // A model with no price adds nothing to the cost; a chat with no priced model has none to show.
  const sum = (costs: (number | null)[]) => (costs.every((cost) => cost === null) ? null : costs.reduce<number>((total, cost) => total + (cost ?? 0), 0));
  return {
    promptToday: mine.reduce((total, row) => total + row.today.promptTokens, 0),
    outputToday: mine.reduce((total, row) => total + row.today.outputTokens, 0),
    costToday: sum(mine.map((row) => row.today.costUsd)),
    costMonth: sum(mine.map((row) => row.month.costUsd)),
  };
}

// Each chat that is running, subtasks and peer work included, or waiting for the owner.
// Only a running chat can be waiting: an execution that ends answers every open ask
// "cancelled". So the log of an idle chat is never folded: Activity redraws on every
// event of any chat, and folding them all would grow with history.
export function chatRows(state: ClientState, activity: Activity | null): ChatRow[] {
  const rows: ChatRow[] = [];
  for (const [thread, summary] of state.threads) {
    if (!summary.running) continue;
    const read = readThread(state.events.get(thread) ?? []);
    const command = activity?.commands[thread];
    rows.push({
      thread,
      label: threadLabel(state, thread) ?? thread,
      kind: read.kind,
      state: stateOf(read),
      forChat: read.peer?.sender,
      model: read.model,
      provider: providerLabel(read.provider, read.model),
      cores: command?.cores ?? 0,
      memoryBytes: command?.memoryBytes ?? 0,
      ...spentBy(activity?.usage ?? [], thread),
    });
  }
  return rows;
}

// Commands that have gone on for more than a minute: dev servers and watchers, mostly.
// desk has no classifier yet, so how long a command has run is what tells them from a build.
export const SERVICE_AFTER_MS = 60_000;

export function serviceRows(state: ClientState, activity: Activity | null, now: number): ServiceRow[] {
  const rows: ServiceRow[] = [];
  for (const [thread, summary] of state.threads) {
    if (!summary.running) continue;
    const { calls } = readThread(state.events.get(thread) ?? []);
    for (const call of calls.values()) {
      const runningMs = now - call.startedAt;
      if (call.kind !== "execute" || runningMs < SERVICE_AFTER_MS) continue;
      const command = activity?.commands[thread];
      rows.push({ thread, label: threadLabel(state, thread) ?? thread, command: call.title, runningMs, cores: command?.cores ?? 0, memoryBytes: command?.memoryBytes ?? 0 });
    }
  }
  return rows;
}
