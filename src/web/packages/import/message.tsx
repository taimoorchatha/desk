// One import.message in a record (docs/spec/import.md, decisions 3 and 9),
// in desk's own style: the owner's words, the assistant's text with its
// thinking folded, a system note folded, and a tool call as a folded card
// holding its result. Everything is the record's text, drawn as text: never
// Markdown, HTML or a link the record supplies.
import { useContext, useState } from "react";
import type { EventData, StoredEvent } from "../../../types.ts";
import { WithActions } from "../../hover-actions.tsx";
import { CopyButton } from "../../markdown.tsx";
import { RawText, RawToggle } from "../../raw.tsx";
import { Slot, type MessageRendererProps } from "../../slots.tsx";
import { ContinueFrom } from "./continue.tsx";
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

// "Continue from here" (#117): on the owner's message, a new chat that keeps
// what came before it and starts with these words to change; on any other,
// one that keeps the record through it.
function ContinueFromHere({ event }: { event: StoredEvent }) {
  const setFrom = useContext(ContinueFrom);
  // A record drawn above the chat that continues it in place has no box to edit in.
  if (!setFrom) return null;
  const data = event.data as Message;
  const isOwners = data.role === "user";
  const tip = isOwners ? "Start a new chat that carries this chat up to this message and lets you rewrite it." : "Start a new chat that carries this chat through this message.";
  return <button title={`${tip} This chat stays as it is.`} onClick={() => setFrom({ id: event.id, text: isOwners ? data.text : "" })}>Continue from here</button>;
}

function Cut({ data }: { data: Message }) {
  if (!data.cut) return null;
  return <div className="notice">{numberText(data.cut)} more characters were left out at import.</div>;
}

export function ImportedMessage({ event, events }: MessageRendererProps) {
  const data = event.data as Message;
  const pairs = pairsOf(events);
  const [raw, setRaw] = useState(false);
  const isAnswered = data.role === "result" && data.call !== undefined && pairs.calls.has(data.call);
  // A result shows inside its call's card.
  if (isAnswered) return null;
  const actions = (
    <>
      <CopyButton text={data.text} />
      <ContinueFromHere event={event} />
      <RawToggle raw={raw} onToggle={() => setRaw(!raw)} />
      <Slot name="event.action" props={{ event, events }} />
    </>
  );
  if (data.role === "user") {
    return (
      <WithActions className="msg turn-start" actions={actions}>
        <div className="msg user" title={data.at}>
          {raw ? <RawText text={data.text} /> : data.text}
          <FileList event={event} />
          <Cut data={data} />
        </div>
      </WithActions>
    );
  }
  if (data.role === "assistant") {
    return (
      <WithActions actions={actions}>
        <AssistantText event={event} data={data} raw={raw} />
      </WithActions>
    );
  }
  if (data.role === "system") {
    return (
      <WithActions actions={actions}>
        <details className="msg imported-note">
          <summary>Note from the imported chat</summary>
          {raw ? <RawText text={data.text} /> : <div className="imported-text">{data.text}</div>}
          <Cut data={data} />
        </details>
      </WithActions>
    );
  }
  const result = data.role === "call" && data.call !== undefined ? pairs.results.get(data.call) : undefined;
  return <CallCard event={event} result={result} events={events} />;
}

function AssistantText({ event, data, raw }: { event: StoredEvent; data: Message; raw: boolean }) {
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
      {raw ? <RawText text={data.text} /> : <div className="imported-text">{data.text}</div>}
      <FileList event={event} />
      <Cut data={data} />
    </div>
  );
}

// A call with its result; a result whose call isn't loaded shows on its own.
// The call and the result each carry their own actions, as desk's own tool
// steps do, so a secret in either can be redacted alone.
function CallCard({ event, result, events }: { event: StoredEvent; result: StoredEvent | undefined; events: StoredEvent[] }) {
  const data = event.data as Message;
  const answerEvent = data.role === "result" ? event : result;
  const answer = answerEvent?.data as Message | undefined;
  const status = answer?.status ?? (data.role === "call" ? "no result" : "");
  const title = data.role === "call" ? data.name ?? "tool" : "Result";
  return (
    <details className="msg imported-call">
      <summary>
        {title} <span className="step-status">{status}</span>
      </summary>
      {data.role === "call" && (
        <WithActions className="imported-part" actions={<PartActions event={event} events={events} />}>
          <pre>{data.text}</pre>
          <Cut data={data} />
        </WithActions>
      )}
      {answerEvent && answer && (
        <WithActions className="imported-part" actions={<PartActions event={answerEvent} events={events} />}>
          <pre>{answer.text}</pre>
          <Cut data={answer} />
          {result && <FileList event={result} />}
        </WithActions>
      )}
    </details>
  );
}

function PartActions({ event, events }: { event: StoredEvent; events: StoredEvent[] }) {
  return (
    <>
      <CopyButton text={(event.data as Message).text} />
      <ContinueFromHere event={event} />
      <Slot name="event.action" props={{ event, events }} />
    </>
  );
}
