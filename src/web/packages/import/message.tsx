// One import.message in a record (docs/spec/import.md, decisions 3 and 9),
// in desk's own style: the owner's words, the assistant's text with its
// thinking folded, a system note folded, and a tool call as a folded card
// holding its result. Everything is the record's text, drawn as text: never
// Markdown, HTML or a link the record supplies.
import { useState } from "react";
import type { EventData, StoredEvent } from "../../../types.ts";
import { WithActions } from "../../hover-actions.tsx";
import { CopyButton } from "../../markdown.tsx";
import { Slot, type MessageRendererProps } from "../../slots.tsx";
import { FileList } from "./files.tsx";
import { numberText } from "./requests.ts";

type Message = EventData["import.message"];

// Results by the call they answer, and the calls loaded, built once per page of messages.
type Pairs = { results: Map<string, StoredEvent>; calls: Set<string> };
const pairsByList = new WeakMap<StoredEvent[], Pairs>();

function pairsOf(events: StoredEvent[]): Pairs {
  const known = pairsByList.get(events);
  if (known) return known;
  const pairs: Pairs = { results: new Map(), calls: new Set() };
  for (const event of events) {
    if (event.type !== "import.message") continue;
    const data = event.data as Message;
    if (data.call === undefined) continue;
    if (data.role === "call") pairs.calls.add(data.call);
    if (data.role === "result" && !pairs.results.has(data.call)) pairs.results.set(data.call, event);
  }
  pairsByList.set(events, pairs);
  return pairs;
}

function Cut({ data }: { data: Message }) {
  if (!data.cut) return null;
  return <div className="notice">{numberText(data.cut)} more characters were left out at import.</div>;
}

export function ImportedMessage({ event, events }: MessageRendererProps) {
  const data = event.data as Message;
  const pairs = pairsOf(events);
  const isAnswered = data.role === "result" && data.call !== undefined && pairs.calls.has(data.call);
  // A result shows inside its call's card.
  if (isAnswered) return null;
  const actions = (
    <>
      <CopyButton text={data.text} />
      <Slot name="event.action" props={{ event, events }} />
    </>
  );
  if (data.role === "user") {
    return (
      <WithActions className="msg turn-start" actions={actions}>
        <div className="msg user" title={data.at}>
          {data.text}
          <FileList event={event} />
          <Cut data={data} />
        </div>
      </WithActions>
    );
  }
  if (data.role === "assistant") {
    return (
      <WithActions actions={actions}>
        <AssistantText event={event} data={data} />
      </WithActions>
    );
  }
  if (data.role === "system") {
    return (
      <details className="msg imported-note">
        <summary>Note from the imported chat</summary>
        <div className="imported-text">{data.text}</div>
        <Cut data={data} />
      </details>
    );
  }
  const result = data.role === "call" && data.call !== undefined ? pairs.results.get(data.call) : undefined;
  return <CallCard event={event} result={result} />;
}

function AssistantText({ event, data }: { event: StoredEvent; data: Message }) {
  const [showThinking, setShowThinking] = useState(false);
  return (
    <div className="msg" title={data.at}>
      {data.thinking && (
        <button className="show-thinking" onClick={() => setShowThinking(!showThinking)}>
          {showThinking ? "Hide thinking" : "Show thinking"}
        </button>
      )}
      {showThinking && <div className="thinking">{data.thinking}</div>}
      {data.model && <div className="usage">{data.model}</div>}
      <div className="imported-text">{data.text}</div>
      <FileList event={event} />
      <Cut data={data} />
    </div>
  );
}

// A call with its result; a result whose call isn't loaded shows on its own.
function CallCard({ event, result }: { event: StoredEvent; result: StoredEvent | undefined }) {
  const data = event.data as Message;
  const answer = data.role === "result" ? data : (result?.data as Message | undefined);
  const status = answer?.status ?? (data.role === "call" ? "no result" : "");
  const title = data.role === "call" ? data.name ?? "tool" : "Result";
  return (
    <details className="msg imported-call">
      <summary>
        {title} <span className="step-status">{status}</span>
      </summary>
      {data.role === "call" && <pre>{data.text}</pre>}
      {data.role === "call" && <Cut data={data} />}
      {answer && <pre>{answer.text}</pre>}
      {answer && <Cut data={answer} />}
      {result && <FileList event={result} />}
    </details>
  );
}
