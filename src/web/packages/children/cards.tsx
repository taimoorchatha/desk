// The parent's cards for start_chat and read_chat (docs/spec/child-chats.md,
// decision 11): one line naming the chat, its model and what it is doing, and
// read_chat's report folded. While a call waits on a chat that asks the owner,
// a line under the timeline carries that ask with its buttons, so a folded
// timeline never hides it. Every word a model wrote is drawn as text.
import { useState, useSyncExternalStore } from "react";
import type { EventData, PermissionDecision, StoredEvent } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { HiddenNote, Shown } from "../../hidden.tsx";
import type { MessageRendererProps, ToolRendererProps } from "../../slots.tsx";
import { threadLabel, useStore, useThread, type ClientState, type Store } from "../../store.ts";
import { hasOpenAsk } from "./tree.ts";

type Started = EventData["tool.started"];
type Asked = EventData["perm.asked"];

// The chat a call is about: a read or a follow-up names it, and a new chat
// names the call that made it in its thread.created.
export function chatOfCall(state: ClientState, started: Started): string | undefined {
  const named = (started.input as { chat?: unknown } | null)?.chat;
  if (typeof named === "string") return named;
  if (started.name !== "start_chat") return undefined;
  for (const summary of state.threads.values()) {
    if (summary.childBy !== "model") continue;
    const first = state.events.get(summary.id)?.[0];
    const parent = first?.type === "thread.created" ? (first.data as EventData["thread.created"]).parent : undefined;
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

// A string snapshot, so the card redraws when its chat changes and not for every other chat.
function useChatFacts(store: Store, started: Started): ChatFacts | null {
  const snapshot = () => {
    const chat = chatOfCall(store.get(), started);
    return JSON.stringify(chat ? factsOf(store.get(), chat) : null);
  };
  return JSON.parse(useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot));
}

const firstLine = (text: string) => text.split("\n")[0] ?? "";

export function StartChatCard({ started, ended }: ToolRendererProps) {
  const store = useStore();
  const chat = useChatFacts(store, started);
  const isFollowUp = typeof (started.input as { chat?: unknown } | null)?.chat === "string";
  if (!chat) {
    const why = ended ? firstLine(ended.output) : "starting";
    const isFailed = ended !== undefined && ended.status !== "completed";
    return <div className={isFailed ? "step child-card failed" : "step child-card"}>↳ {started.title} · {why}</div>;
  }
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

function openAsks(events: StoredEvent[]): Asked[] {
  const answered = new Set(events.filter((event) => event.type === "perm.answered").map((event) => (event.data as EventData["perm.answered"]).askId));
  return events.filter((event) => event.type === "perm.asked").map((event) => event.data as Asked).filter((asked) => !answered.has(asked.askId));
}

const WAITS = new Set(["start_chat", "read_chat"]);

// Drawn for every tool.started; only a waiting start_chat or read_chat shows anything.
export function WaitingAsk({ event, events, index }: MessageRendererProps) {
  const started = event.data as Started;
  if (!WAITS.has(started.name)) return null;
  const isEnded = index ? index.endedByCall.has(started.callId) : events.some((each) => each.type === "tool.ended" && (each.data as { callId: string }).callId === started.callId);
  if (isEnded) return null;
  return <AskOfChat started={started} />;
}

type Answer = Exclude<PermissionDecision, "cancelled">;

function AskOfChat({ started }: { started: Started }) {
  const store = useStore();
  const chat = useChatFacts(store, started);
  const asks = openAsks(useThread(store, chat?.id ?? ""));
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const asked = asks[0];
  if (!chat || !asked) return null;

  // Answered through the chat's own route: the chat's card then shows it answered too.
  async function answer(decision: Answer) {
    setSending(asked!.askId);
    try {
      await postJson(`/api/threads/${chat!.id}/permissions/${asked!.askId}`, { decision });
      setError(null);
    } catch (err) {
      setError(String(err));
      setSending(null);
    }
  }

  const disabled = sending === asked.askId;
  const more = asks.length > 1 ? ` (and ${asks.length - 1} more there)` : "";
  return (
    <div className="msg approval child-ask">
      <div className="approval-why">
        "<Shown text={chat.label} />" asks{more}: <Shown text={asked.tool} />. <Shown text={asked.reason} /> <a href={`#t-${chat.id}`}>Open</a>
      </div>
      <pre><Shown text={asked.summary} /></pre>
      <HiddenNote texts={[chat.label, asked.tool, asked.reason, asked.summary]} />
      <div className="approval-answers">
        <button disabled={disabled} onClick={() => void answer("allow_once")}>{asked.tool === "run_command" ? "Allow for this command" : "Allow once"}</button>
        {!asked.once && <button disabled={disabled} onClick={() => void answer("allow_always")}>Always in that chat</button>}
        <button disabled={disabled} onClick={() => void answer("deny")}>Deny</button>
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
