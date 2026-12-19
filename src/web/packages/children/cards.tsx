// The parent's cards for start_chat and read_chat (docs/spec/child-chats.md,
// decision 11): one line naming the chat, its model and what it is doing, and
// read_chat's report folded. While a call waits on a chat that asks the owner,
// that chat's ask cards show under the call, so a folded timeline never hides
// them. Every word a model wrote is drawn as text.
import { useContext, useSyncExternalStore } from "react";
import type { EventData, StoredEvent } from "../../../types.ts";
import { HiddenNote, Shown } from "../../hidden.tsx";
import { Slot, type MessageRendererProps, type ToolRendererProps } from "../../slots.tsx";
import { TabThreadContext, threadLabel, useStore, useThread, type ClientState, type Store } from "../../store.ts";
import { hasOpenAsk } from "./tree.ts";

type Started = EventData["tool.started"];
type Asked = EventData["perm.asked"];

function parentOf(state: ClientState, chat: string) {
  const first = state.events.get(chat)?.[0];
  return first?.type === "thread.created" ? (first.data as EventData["thread.created"]).parent : undefined;
}

// Whether this timeline's model started the chat, as the server's
// startedFrom (src/children/create.ts) reads it: a model's call made it, in
// this thread or in the part of the view a branch inherits. A model can name
// any chat, and that chat's asks must not show here with answer buttons.
function isStartedHere(state: ClientState, chat: string, tab: string, view: () => StoredEvent[]): boolean {
  const parent = parentOf(state, chat);
  if (!parent || parent.by !== "model") return false;
  if (parent.thread === tab) return true;
  const isTheCall = (event: StoredEvent) => event.type === "tool.started" && event.thread === parent.thread && (event.data as Started).callId === parent.call;
  return view().some(isTheCall);
}

// The chat a call is about: a read or a follow-up names it, and a new chat
// names the call that made it in its thread.created. `tab` is the thread
// whose timeline shows the call, and `view` that timeline's events.
export function chatOfCall(state: ClientState, started: Started, tab: string | null, view: () => StoredEvent[]): string | undefined {
  const named = (started.input as { chat?: unknown } | null)?.chat;
  if (typeof named === "string") return tab !== null && isStartedHere(state, named, tab, view) ? named : undefined;
  if (started.name !== "start_chat") return undefined;
  for (const summary of state.threads.values()) {
    if (summary.childBy !== "model") continue;
    const parent = parentOf(state, summary.id);
    const isFromCall = parent?.call === started.callId && parent.execution === started.executionId;
    if (isFromCall) return summary.id;
  }
  return undefined;
}

type ChatFacts = { id: string; label: string; model: string; state: string };

function factsOf(state: ClientState, chat: string): ChatFacts | null {
  const summary = state.threads.get(chat);
  if (!summary) return null;
  let doing = summary.running ? "running" : "done";
  if (hasOpenAsk(state.events.get(chat))) doing = "needs you";
  return { id: chat, label: threadLabel(state, chat) ?? summary.title, model: summary.model, state: doing };
}

// A string snapshot, so the card redraws when its chat changes and not for
// every other chat. A tool card knows its timeline only from the tab it is
// drawn in; a timeline row is given its thread and view.
type Timeline = { tab: string; view: StoredEvent[] };
function useChatFacts(store: Store, started: Started, timeline?: Timeline): ChatFacts | null {
  const tabShown = useContext(TabThreadContext);
  const tab = timeline?.tab ?? tabShown;
  const snapshot = () => {
    const view = () => timeline?.view ?? (tab ? store.viewOf(tab) : []);
    const chat = chatOfCall(store.get(), started, tab, view);
    return JSON.stringify(chat ? factsOf(store.get(), chat) : null);
  };
  return JSON.parse(useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot));
}

const firstLine = (text: string) => text.split("\n")[0] ?? "";

export function StartChatCard({ started, ended }: ToolRendererProps) {
  const store = useStore();
  const chat = useChatFacts(store, started);
  const named = (started.input as { chat?: unknown } | null)?.chat;
  const isFollowUp = typeof named === "string";
  // A failed step stays in view when the timeline folds, so it must say it failed and why.
  const isFailed = ended !== undefined && ended.status !== "completed";
  if (isFailed && isFollowUp) {
    const name = chat ? `"${chat.label}"` : `chat ${named}`;
    return <div className="step child-card failed">↳ Couldn't give {name} its next task: {firstLine(ended.output)}</div>;
  }
  if (isFailed) return <div className="step child-card failed">↳ {started.title} · {firstLine(ended.output)}</div>;
  if (!chat) return <div className="step child-card">↳ {started.title} · {ended ? firstLine(ended.output) : "starting"}</div>;
  return (
    <div className="step child-card">
      ↳ {isFollowUp ? "Gave" : "Started"} "{chat.label}"{isFollowUp ? " its next task" : ""} · {chat.model} · {chat.state} · <a href={`#t-${chat.id}`}>Open</a>
    </div>
  );
}

// "Reply from chat "X" (id): done, 6 steps, 48k tokens" shows as what follows the id.
function outcomeOf(output: string): string {
  const line = firstLine(output);
  if (!line.startsWith("Reply from chat ")) return line;
  return line.slice(line.indexOf("): ") + 3);
}

export function ReadChatCard({ started, ended }: ToolRendererProps) {
  const store = useStore();
  const chat = useChatFacts(store, started);
  const input = started.input as { chat?: string; wait?: unknown } | null;
  const name = chat ? `"${chat.label}"` : `chat ${input?.chat ?? ""}`;
  const isWaiting = input?.wait === true;
  if (!ended) return <div className="step child-card">↳ {isWaiting ? "Waiting for" : "Reading"} {name}…</div>;
  return (
    <details className={ended.status === "completed" ? "step child-card" : "step child-card failed"}>
      <summary>↳ Read {name} · {outcomeOf(ended.output)}</summary>
      <pre>{ended.output}</pre>
    </details>
  );
}

// The asks of the chat a call waits on that were open at some point while it
// waited: still open, or answered after the call started. An answered one
// stays in place, greyed out, so a click meant for it never lands on the ask
// that would otherwise take its place.
function asksDuring(events: StoredEvent[], since: number): StoredEvent[] {
  const answeredAt = new Map<string, number>();
  for (const event of events) {
    if (event.type === "perm.answered") answeredAt.set((event.data as EventData["perm.answered"]).askId, event.cursor);
  }
  return events.filter((event) => {
    if (event.type !== "perm.asked") return false;
    const at = answeredAt.get((event.data as Asked).askId);
    return at === undefined || at > since;
  });
}

const WAITS = new Set(["start_chat", "read_chat"]);

// Drawn for every tool.started; only a waiting start_chat or read_chat shows anything.
export function WaitingAsk({ event, events, index }: MessageRendererProps) {
  const started = event.data as Started;
  if (!WAITS.has(started.name)) return null;
  const isEnded = index ? index.endedByCall.has(started.callId) : events.some((each) => each.type === "tool.ended" && (each.data as { callId: string }).callId === started.callId);
  if (isEnded) return null;
  return <AsksOfChat call={event} view={events} />;
}

// Each ask is drawn by the cards that draw it in that chat's own timeline, so
// its buttons say what they do there: the pair card for a message to another
// chat, "Always allow network" for a network ask. They answer through that
// chat's route.
function AsksOfChat({ call, view }: { call: StoredEvent; view: StoredEvent[] }) {
  const store = useStore();
  const tab = useContext(TabThreadContext) ?? call.thread;
  const chat = useChatFacts(store, call.data as Started, { tab, view });
  const events = useThread(store, chat?.id ?? "");
  const asks = asksDuring(events, call.cursor);
  if (!chat || asks.length === 0) return null;
  return (
    <div className="child-asks">
      <div className="approval-why">
        "<Shown text={chat.label} />" asks · <a href={`#t-${chat.id}`}>Open</a>
      </div>
      <HiddenNote texts={[chat.label]} />
      {asks.map((ask) => <Slot key={ask.id} name="message.renderer" keyedBy="perm.asked" props={{ event: ask, events, store }} />)}
    </div>
  );
}
