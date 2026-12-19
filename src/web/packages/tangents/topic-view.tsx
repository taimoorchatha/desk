// One topic's conversation in the panel: what was asked, the answer as it
// streams, and how it ended.
import { useEffect, useState } from "react";
import { branchOf } from "../../../branches/view.ts";
import { Markdown, StreamingMarkdown } from "../../markdown.tsx";
import type { EventData, StoredEvent } from "../../../types.ts";
import { Slot } from "../../slots.tsx";
import { TabThreadContext, useLive, useThread, type Store } from "../../store.ts";
import { questionOf } from "./quote.ts";
import { failureOf, stateOf, turnsOf, usageLine, type Topic } from "./topics.ts";

// An event's time is a clock string that starts with its milliseconds.
function clockOf(at: string): string {
  return new Date(parseInt(at, 10)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// Ticks on its own, so only this line re-renders each second.
function Thinking({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <p className="notice">Thinking… {Math.max(0, Math.floor((now - since) / 1000))}s</p>;
}

// A question about part of a message shows that part above the question,
// so it is in the panel even when the message no longer holds it.
function Asked({ text, event }: { text: string; event: StoredEvent }) {
  const { quote } = event.data as EventData["msg.user"];
  if (!quote) return <span className="tangent-asked">{text}</span>;
  return (
    <>
      <blockquote className="tangent-quote">{quote.text}</blockquote>
      <span className="tangent-asked">{questionOf(text, quote)}</span>
    </>
  );
}

export function TopicView({ store, topic }: { store: Store; topic: Topic }) {
  const own = useThread(store, topic.thread.id);
  const live = useLive(store, topic.thread.id);
  const state = stateOf(topic.thread, own);
  const forkedAfter = branchOf(own)?.after;
  const seen = store.viewOf(topic.thread.branchFrom ?? "").find((event) => event.id === forkedAfter);
  const since = parseInt(own.findLast((event) => event.type === "msg.user")?.at ?? String(Date.now()), 10);
  return (
    <div className="tangent-body" tabIndex={0}>
      {seen && <p className="notice">Sees this chat up to {clockOf(seen.at)} · no tools · not added to it</p>}
      {turnsOf(own).map((turn) => (
        <div key={turn.id} className="tangent-turn">
          <strong>{turn.who === "you" ? "You" : "desk"}</strong>
          {turn.who === "you" ? <Asked text={turn.text} event={own.find((event) => event.id === turn.id)!} /> : <Markdown text={turn.text} />}
          {turn.who === "you" && (
            <TabThreadContext.Provider value={topic.thread.id}>
              <Slot name="event.action" props={{ event: own.find((event) => event.id === turn.id)!, events: own }} />
            </TabThreadContext.Provider>
          )}
        </div>
      ))}
      {state === "answering" && live?.text && <StreamingMarkdown text={live.text} />}
      {state === "answering" && !live?.text && <Thinking since={since} />}
      {state === "stopped" && <p className="notice">Stopped</p>}
      {state === "failed" && <p className="error">The answer failed: {failureOf(own)}</p>}
      {state === "answered" && <p className="usage">{usageLine(own)}</p>}
    </div>
  );
}
