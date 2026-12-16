// Messages between chats, as each side sees them: the target shows a message
// in a bubble of its own, never as the owner's, and the sender's step says
// which chat it asked and whether the answer has come.
import { waitingMessages } from "../../../peers/release.ts";
import type { EventData, PeerPending, StoredEvent } from "../../../types.ts";
import { Markdown } from "../../markdown.tsx";
import type { MessageRendererProps, ToolRendererProps } from "../../slots.tsx";
import { useStore, useThread } from "../../store.ts";

function pendingOf(events: StoredEvent[], message: string): PeerPending | undefined {
  const found = events.find((event) => event.type === "peer.pending" && (event.data as PeerPending).message === message);
  return found?.data as PeerPending | undefined;
}

function showElement(id: string) {
  document.getElementById(id)?.scrollIntoView({ block: "center" });
}

const HEADINGS = { send: "Message from", ask: "Question from", answer: "Answer from" };

// The msg.user desk wrote when it released another chat's message.
export function PeerBubble({ event, events }: MessageRendererProps) {
  const store = useStore();
  const message = (event.data as EventData["msg.user"]).from?.peer;
  if (!message) return null;
  const pending = pendingOf(events, message);
  if (!pending) return <div className="msg peer notice">A message from another chat</div>;
  const { sender, from, kind, text, inReplyTo } = pending;
  const question = inReplyTo ? pendingOf(store.get().events.get(from.thread) ?? [], inReplyTo) : undefined;
  return (
    <div className="msg peer" id={kind === "answer" ? `answer-${inReplyTo}` : undefined}>
      <div className="peer-from">
        {HEADINGS[kind]} <a href={`#t-${from.thread}`}>chat {sender.title}</a>
        <span className="peer-meta">{from.thread} · {sender.workspace}</span>
      </div>
      {question && <div className="peer-question">Your question: {question.text}</div>}
      <Markdown text={text} />
    </div>
  );
}

// A message that waits in this chat until it's free.
export function PeerWaiting({ event, events }: MessageRendererProps) {
  const data = event.data as PeerPending;
  const isWaiting = waitingMessages(events).some((each) => each.message === data.message);
  if (!isWaiting) return null;
  // The asker's step links to an answer here, waiting or shown.
  const id = data.kind === "answer" ? `answer-${data.inReplyTo}` : undefined;
  return <div className="msg notice" id={id}>A message from chat {data.sender.title} waits until this chat is free</div>;
}

// desk's note that a command changed a file another chat claimed. Only notes
// marked shown are drawn: the rewind's note to the model repeats what its
// own card already says.
export function SystemNote({ event }: MessageRendererProps) {
  const { text, shown } = event.data as EventData["msg.system"];
  if (!shown) return null;
  return <div className="msg notice">{text}</div>;
}

const STATUS_LABEL = { completed: "done", error: "failed", aborted: "aborted" };

// ask_chat and send_to_chat: the chat by title, and what became of the message.
export function PeerStep({ started, ended }: ToolRendererProps) {
  const store = useStore();
  const input = started.input as { chat?: string; question?: string; text?: string };
  const target = input.chat ?? "";
  const targetEvents = useThread(store, target);
  const title = store.get().threads.get(target)?.title ?? target;
  const sent = targetEvents.find((event) => event.type === "peer.pending" && (event.data as PeerPending).from.call === started.callId);
  const message = (sent?.data as PeerPending | undefined)?.message;
  const isMark = (event: StoredEvent, type: string) => event.type === type && (event.data as { message: string }).message === message;
  const answered = targetEvents.some((event) => isMark(event, "peer.answered"));
  const withdrawn = targetEvents.some((event) => isMark(event, "peer.withdrawn"));
  const isAsk = started.name === "ask_chat";

  const stepStatus = ended ? STATUS_LABEL[ended.status] : "running";
  let status = stepStatus;
  if (message && isAsk) status = answered ? "answered" : "waiting for an answer";
  if (withdrawn) status = "withdrawn";
  return (
    <details className={`step ${stepStatus}`}>
      <summary>
        {isAsk ? "asked" : "messaged"} chat {title} <span className="step-status">{status}</span>
      </summary>
      <div className="peer-question">{input.question ?? input.text}</div>
      {answered && <button className="link" onClick={() => showElement(`answer-${message}`)}>Show the answer</button>}
      {ended && <pre>{ended.output}</pre>}
    </details>
  );
}
