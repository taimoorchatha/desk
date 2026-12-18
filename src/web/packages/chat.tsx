// How the conversation's own events show in a chat: user messages, replies,
// and how each reply ended and what it cost.
import { useState } from "react";
import { replyText, replyThinking } from "../../llm/content.ts";
import { wroteToolCallAsText } from "../../llm/text-calls.ts";
import type { EventData, StoredEvent, Usage } from "../../types.ts";
import { CopyButton, Markdown } from "../markdown.tsx";
import "./chat.css";
import { definePackage, Slot, type MessageRendererProps, type TimelineIndex } from "../slots.tsx";

function UserMessage({ event, events, index }: MessageRendererProps) {
  const data = event.data as EventData["msg.user"];
  // desk's line for a message from elsewhere, such as another chat, isn't
  // the owner's: the package it came from shows it.
  if (data.from) return null;
  return (
    <>
      <div className="msg user" title={timeOf(event.at)}>
        {data.text}
        {data.delivery === "queue" && isWaiting(event, events, index) && <div className="notice">Queued until the running reply ends</div>}
      </div>
      <Slot name="event.action" props={{ event, events }} />
    </>
  );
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

// UI only: the model is never sent this, so its next request is unchanged.
const TEXT_CALL_HINT = "This model wrote a tool call as text instead of calling the tool. It may be weak at tools.";

function Reply({ event, events }: MessageRendererProps) {
  const data = event.data as EventData["msg.assistant"];
  const [showThinking, setShowThinking] = useState(false);
  const text = replyText(data.content, "\n\n");
  // Thinking stays hidden unless the owner opens it, and then shows as plain
  // text: it is the model's working, not a formatted answer.
  const thinking = replyThinking(data.content, "\n\n");
  const isRefusal = data.stopReason === "refusal";
  // A tool step with only thinking draws no row: the timeline folds a run into
  // one line, and a row here would land below that line, apart from its step.
  if (!text && !isRefusal) return null;
  return (
    <>
      <div className="msg" title={timeOf(event.at)}>
        {thinking && (
          <button className="show-thinking" onClick={() => setShowThinking(!showThinking)}>
            {showThinking ? "Hide thinking" : "Show thinking"}
          </button>
        )}
        {showThinking && <div className="thinking">{thinking}</div>}
        {text && <Markdown text={text} />}
        {text && <CopyButton text={text} />}
        {isRefusal && <div className="notice">The model declined to answer this.</div>}
        {wroteToolCallAsText(data.content) && <div className="notice">{TEXT_CALL_HINT}</div>}
      </div>
      {text && <Slot name="event.action" props={{ event, events }} />}
    </>
  );
}

const ENDINGS = { done: "The reply ended early", stopped: "Stopped", failed: "The reply failed", cut: "Cut off when desk restarted" };

// A notice for any reply that ended badly, then what the whole reply cost.
function ExecutionEnded({ event, events, index }: MessageRendererProps) {
  const data = event.data as EventData["execution.ended"];
  const isDone = data.outcome === "done" && data.error === undefined;
  // The restart was desk's own, after the step finished: the reply goes on below.
  const isClean = isDone || data.drained === true;
  const isReplyHere = (e: StoredEvent) => e.type === "msg.assistant" && (e.data as EventData["msg.assistant"]).executionId === data.executionId;
  const replies = index ? (index.repliesByExecution.get(data.executionId) ?? []) : events.filter(isReplyHere);
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const reply of replies) {
    const used = (reply.data as EventData["msg.assistant"]).usage;
    usage.input += used.input;
    usage.output += used.output;
    usage.cacheRead += used.cacheRead;
    usage.cacheWrite += used.cacheWrite;
  }
  return (
    <>
      {!isClean && <div className="msg notice error">{ENDINGS[data.outcome]}{data.error ? `: ${data.error}` : ""}</div>}
      {replies.length > 0 && <div className="msg usage">{formatUsage(usage)}</div>}
    </>
  );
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
  slots: {
    "message.renderer": [
      { type: "msg.user", render: UserMessage },
      { type: "msg.assistant", render: Reply },
      { type: "execution.ended", render: ExecutionEnded },
    ],
  },
});
