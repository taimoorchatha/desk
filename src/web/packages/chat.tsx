// How the conversation's own events show in a chat: user messages, replies,
// and how each reply ended and what it cost.
import { useCallback, useContext, useState, type ReactNode } from "react";
import { replyText, replyThinking } from "../../llm/content.ts";
import { wroteToolCallAsText } from "../../llm/text-calls.ts";
import type { EventData, StoredEvent, Usage } from "../../types.ts";
import { WithActions } from "../hover-actions.tsx";
import { CopyButton, Markdown, type CodeActions } from "../markdown.tsx";
import { RawText, RawToggle } from "../raw.tsx";
import "./chat.css";
import { chatMenuItems, shownText } from "./chat-menu.ts";
import { definePackage, Slot, type MessageRendererProps, type TimelineIndex } from "../slots.tsx";
import { TabThreadContext } from "../store.ts";

// The mark the context menu finds a message by. The tab's thread, not the
// event's, because a branch shows events it inherited.
function MessageMark({ event, children }: { event: StoredEvent; children: ReactNode }) {
  const tab = useContext(TabThreadContext) ?? event.thread;
  return <div className="msg-mark" data-menu="message" data-thread={tab} data-event={event.id}>{children}</div>;
}

function UserMessage({ event, events, index }: MessageRendererProps) {
  const data = event.data as EventData["msg.user"];
  const [raw, setRaw] = useState(false);
  // desk's line for a message from elsewhere, such as another chat, isn't
  // the owner's: the package it came from shows it.
  if (data.from) return null;
  const actions = (
    <>
      <RawToggle raw={raw} onToggle={() => setRaw(!raw)} />
      <Slot name="event.action" props={{ event, events }} />
    </>
  );
  return (
    <MessageMark event={event}>
      <WithActions className="msg turn-start" actions={actions}>
        <div className="msg user" title={timeOf(event.at)}>
          {raw ? <RawText text={data.text} /> : <span data-copy>{data.text}</span>}
          {data.delivery === "queue" && isWaiting(event, events, index) && <div className="notice">Queued until the running reply ends</div>}
        </div>
      </WithActions>
    </MessageMark>
  );
}

// The text of the message around a Copy button, as the browser shows it.
function copyShown(button: HTMLElement): string {
  const message = button.closest('[data-menu="message"]');
  return message ? shownText(message) : "";
}

// A queued message waits while an execution that started before it is still open.
function isWaiting(message: StoredEvent, events: StoredEvent[], index: TimelineIndex | undefined): boolean {
  if (index) return index.startedOpen.some((started) => started.cursor < message.cursor);
  const executionOf = (event: StoredEvent) => (event.data as EventData["execution.started"]).executionId;
  const ended = new Set(events.filter((event) => event.type === "execution.ended").map(executionOf));
  return events.some((event) => {
    const startedBefore = event.type === "execution.started" && event.cursor < message.cursor;
    return startedBefore && !ended.has(executionOf(event));
  });
}

// chat.code-block: more on a reply's code-block bar beside Copy, such as the
// downloads package's Download. thread is the tab's, which for a branch
// holds the reply it inherited; block counts the reply's code blocks from 0.
export type CodeBlockActionProps = { thread: string; event: string; block: number };

// UI only: the model is never sent this, so its next request is unchanged.
const TEXT_CALL_HINT = "This model wrote a tool call as text instead of calling the tool. It may be weak at tools.";

function Reply({ event, events, index }: MessageRendererProps) {
  const data = event.data as EventData["msg.assistant"];
  const [showThinking, setShowThinking] = useState(false);
  const [raw, setRaw] = useState(false);
  const tab = useContext(TabThreadContext) ?? event.thread;
  const codeActions = useCallback<CodeActions>((block) => <Slot name="chat.code-block" props={{ thread: tab, event: event.id, block }} />, [tab, event.id]);
  const text = replyText(data.content, "\n\n");
  // Thinking stays hidden unless the owner opens it, and then shows as plain
  // text: it is the model's working, not a formatted answer.
  const thinking = replyThinking(data.content, "\n\n");
  const isRefusal = data.stopReason === "refusal";
  // A tool step with only thinking draws no row: the timeline folds a run into
  // one line, and a row here would land below that line, apart from its step.
  if (!text && !isRefusal) return null;
  const cost = costOf(event, events, index);
  const actions = (
    <>
      {/* Copy takes the reply as shown; Copy as Markdown, its source with its fences, links and tables. */}
      {text && <CopyButton text={copyShown} />}
      {text && <CopyButton text={text} label="Copy as Markdown" />}
      {text && <RawToggle raw={raw} onToggle={() => setRaw(!raw)} />}
      {text && <Slot name="event.action" props={{ event, events }} />}
      {cost && <span className="usage">{cost}</span>}
    </>
  );
  return (
    <MessageMark event={event}>
      <WithActions actions={actions}>
        <div className="msg" title={timeOf(event.at)}>
          {thinking && (
            <button className="show-thinking" onClick={() => setShowThinking(!showThinking)}>
              {showThinking ? "Hide thinking" : "Show thinking"}
            </button>
          )}
          {showThinking && <div className="thinking">{thinking}</div>}
          {text && (raw ? <RawText text={text} /> : <Markdown text={text} copy codeActions={codeActions} />)}
          {isRefusal && <div className="notice">The model declined to answer this.</div>}
          {wroteToolCallAsText(data.content) && <div className="notice">{TEXT_CALL_HINT}</div>}
        </div>
      </WithActions>
    </MessageMark>
  );
}

const ENDINGS = { done: "The reply ended early", stopped: "Stopped", failed: "The reply failed", cut: "Cut off when desk restarted" };

// A notice for any reply that ended badly. Its cost shows with its last row,
// or here when no step of it drew one.
function ExecutionEnded({ event, events, index }: MessageRendererProps) {
  const data = event.data as EventData["execution.ended"];
  const isDone = data.outcome === "done" && data.error === undefined;
  // The restart was desk's own, after the step finished: the reply goes on below.
  const isClean = isDone || data.drained === true;
  const replies = repliesOf(data.executionId, events, index);
  const hasNoRow = replies.length > 0 && !replies.some(drawsRow);
  const cost = hasNoRow ? formatUsage(sumUsage(replies)) : null;
  if (isClean) return cost && <div className="msg usage">{cost}</div>;
  const ending = <div className="msg notice error">{ENDINGS[data.outcome]}{data.error ? `: ${data.error}` : ""}</div>;
  if (!cost) return ending;
  return <WithActions actions={<span className="usage">{cost}</span>}>{ending}</WithActions>;
}

function repliesOf(executionId: string, events: StoredEvent[], index: TimelineIndex | undefined): StoredEvent[] {
  const isReplyHere = (e: StoredEvent) => e.type === "msg.assistant" && (e.data as EventData["msg.assistant"]).executionId === executionId;
  return index ? (index.repliesByExecution.get(executionId) ?? []) : events.filter(isReplyHere);
}

// As Reply decides: a step that only calls tools draws no row.
function drawsRow(reply: StoredEvent): boolean {
  const data = reply.data as EventData["msg.assistant"];
  return data.stopReason === "refusal" || replyText(data.content, "\n\n") !== "";
}

function sumUsage(replies: StoredEvent[]): Usage {
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const reply of replies) {
    const used = (reply.data as EventData["msg.assistant"]).usage;
    usage.input += used.input;
    usage.output += used.output;
    usage.cacheRead += used.cacheRead;
    usage.cacheWrite += used.cacheWrite;
  }
  return usage;
}

// What the whole reply cost, for its last row once it has ended; null for any other row.
function costOf(reply: StoredEvent, events: StoredEvent[], index: TimelineIndex | undefined): string | null {
  const { executionId } = reply.data as EventData["msg.assistant"];
  const isEnd = (e: StoredEvent) => e.type === "execution.ended" && (e.data as EventData["execution.ended"]).executionId === executionId;
  const hasEnded = index ? index.endedByExecution.has(executionId) : events.some(isEnd);
  if (!hasEnded) return null;
  const replies = repliesOf(executionId, events, index);
  if (replies.findLast(drawsRow)?.id !== reply.id) return null;
  return formatUsage(sumUsage(replies));
}

// An event's time is a clock string that starts with its milliseconds.
export function timeOf(at: string): string {
  return new Date(parseInt(at, 10)).toLocaleString();
}

function tokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

// "in" counts every prompt token, cached or not, so "cached" reads as a part of it.
export function formatUsage(usage: Usage): string {
  const input = usage.input + usage.cacheRead + usage.cacheWrite;
  return `${tokens(input)} in · ${tokens(usage.cacheRead)} cached · ${tokens(usage.output)} out`;
}

export const chat = definePackage({
  id: "chat",
  defines: { "chat.code-block": { kind: "many" } },
  slots: {
    "context.menu": chatMenuItems,
    "message.renderer": [
      { type: "msg.user", render: UserMessage },
      { type: "msg.assistant", render: Reply },
      { type: "execution.ended", render: ExecutionEnded },
    ],
  },
});
