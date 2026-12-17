// Approval cards for what chats talking to chats asks the owner: a message
// across workspaces (the pair card), a call another chat's message caused
// (peer mode), and listing every chat. Asks that can only be allowed once
// have no "Always". Every other ask is the safety package's to show.
import { useState } from "react";
import type { EventData, PermissionDecision, StoredEvent } from "../../../types.ts";
import { deskFetch } from "../../api.ts";
import { HiddenNote, Shown } from "../../hidden.tsx";
import type { MessageRendererProps } from "../../slots.tsx";
import { useStore } from "../../store.ts";

type Asked = EventData["perm.asked"];
type Answer = Exclude<PermissionDecision, "cancelled">;

export function isPeerAsk(asked: Asked): boolean {
  return asked.tool === "peer" || asked.tool === "list_chats" || asked.peer !== undefined;
}

const OUTCOMES: Record<PermissionDecision, string> = {
  allow_once: "Allowed once",
  allow_always: "Allowed from now on",
  deny: "Denied",
  cancelled: "Cancelled: the reply stopped before you answered",
};

function decisionFor(askId: string, events: StoredEvent[]): PermissionDecision | undefined {
  const answer = events.find((event) => event.type === "perm.answered" && (event.data as EventData["perm.answered"]).askId === askId);
  return (answer?.data as EventData["perm.answered"] | undefined)?.decision;
}

// A chat as the owner checks it: title, id, workspace, provider and trust.
// `shown` is the folder the ask pinned, which is what Allow approves;
// without one, the chat's folder now.
function ChatName({ id, self, shown }: { id: string; self: string; shown?: string }) {
  const store = useStore();
  const workspace = shown ?? store.get().threads.get(id)?.workspace ?? "";
  const title = store.get().threads.get(id)?.title ?? id;
  const name = id === self ? "this chat" : `chat ${title}`;
  return <strong><Shown text={`${name} (${id}, workspace ${workspace}, anthropic, untrusted)`} /></strong>;
}

// Both chats, the message itself, and for a question where its answer goes.
function PairDetail({ asked, thread, isAsk }: { asked: Asked; thread: string; isAsk: boolean }) {
  const pairs = asked.pairs ?? [];
  const target = pairs[0]?.target ?? "";
  return (
    <>
      {pairs.map((pair) => (
        <div key={pair.sender} className="approval-why">
          <ChatName id={pair.sender} self={thread} shown={pair.workspaces?.sender} /> wants to {isAsk ? "ask" : "message"}{" "}
          <ChatName id={pair.target} self={thread} shown={pair.workspaces?.target} />
        </div>
      ))}
      <pre><Shown text={asked.summary} /></pre>
      {isAsk && (
        <div className="approval-why">
          The answer, which may include files from that chat's workspace, goes back to <ChatName id={thread} self={thread} />.
        </div>
      )}
    </>
  );
}

export function PeerApproval({ event, events }: MessageRendererProps) {
  const asked = event.data as Asked;
  // True from a click until the answer arrives, so a second click can't race the first.
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!isPeerAsk(asked)) return null;
  const decision = decisionFor(asked.askId, events);
  const callOf = (each: StoredEvent, type: string) => each.type === type && (each.data as { callId: string }).callId === asked.callId;
  const callEnded = events.some((each) => callOf(each, "tool.ended"));
  const call = events.find((each) => callOf(each, "tool.started"))?.data as EventData["tool.started"] | undefined;
  const isOpen = decision === undefined && !callEnded;
  const disabled = !isOpen || sending;

  async function answer(choice: Answer) {
    setSending(true);
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: choice }) };
    const res = await deskFetch(`/api/threads/${event.thread}/permissions/${asked.askId}`, init).catch((err) => new Response(String(err), { status: 599 }));
    if (res.ok) return;
    setError(await res.text());
    setSending(false);
  }

  const peer = asked.peer;
  const allowOnce = asked.tool === "run_command" ? "Allow for this command" : "Allow once";
  let outcome: string | null = decision ? OUTCOMES[decision] : null;
  if (!decision && callEnded) outcome = "Its call ended before an answer";
  return (
    <div className={isOpen ? "msg approval" : "msg approval closed"}>
      {peer && (
        <div className="approval-why">
          Caused by a message from chat <Shown text={peer.title} /> ({peer.sender}, workspace <Shown text={peer.workspace} />,{" "}
          {peer.trusted ? "trusted" : "untrusted"}).
        </div>
      )}
      {asked.tool === "peer" ? (
        <PairDetail asked={asked} thread={event.thread} isAsk={call?.name === "ask_chat"} />
      ) : (
        <>
          <div className="approval-why"><Shown text={asked.tool} /> needs your approval. <Shown text={asked.reason} /></div>
          <pre><Shown text={asked.summary} /></pre>
        </>
      )}
      <HiddenNote texts={[asked.tool, asked.reason, asked.summary, peer?.title ?? "", peer?.workspace ?? ""]} />
      <div className="approval-answers">
        <button disabled={disabled} onClick={() => void answer("allow_once")}>{allowOnce}</button>
        {!asked.once && (
          <button disabled={disabled} onClick={() => void answer("allow_always")}>
            {asked.tool === "peer" ? "Always for this pair" : "Always for this thread"}
          </button>
        )}
        <button disabled={disabled} autoFocus={peer !== undefined && isOpen} onClick={() => void answer("deny")}>Deny</button>
      </div>
      {outcome && <div className="notice">{outcome}</div>}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
