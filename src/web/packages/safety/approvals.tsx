// Approval cards: a tool call waiting for the owner shows what it would do,
// why desk asks, and the three answers. Once answered, or once its call has
// ended without an answer, the card greys out and says what happened.
import { useState } from "react";
import type { EventData, PermissionDecision, StoredEvent } from "../../../types.ts";
import { deskFetch } from "../../api.ts";
import { definePackage, type MessageRendererProps } from "../../slots.tsx";

type Asked = EventData["perm.asked"];
type Answered = EventData["perm.answered"];

const OUTCOMES: Record<PermissionDecision, string> = {
  allow_once: "Allowed once",
  allow_always: "Allowed for this thread",
  deny: "Denied",
  cancelled: "Cancelled: the reply stopped before you answered",
};

function decisionFor(asked: Asked, events: StoredEvent[]): PermissionDecision | undefined {
  const answer = events.find((event) => event.type === "perm.answered" && (event.data as Answered).askId === asked.askId);
  return (answer?.data as Answered | undefined)?.decision;
}

function ApprovalCard({ event, events }: MessageRendererProps) {
  const asked = event.data as Asked;
  // True from a click until the answer arrives, so a second click can't race the first.
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Chats talking to chats draw their own asks (docs/spec/chats.md): a
  // message between chats, listing every chat, or a call another chat's
  // message caused, which may not be allowed always. One card each.
  const isPeerAsk = asked.tool === "peer" || asked.tool === "list_chats" || asked.peer !== undefined;
  if (isPeerAsk) return null;
  const decision = decisionFor(asked, events);
  const callEnded = events.some((each) => each.type === "tool.ended" && (each.data as EventData["tool.ended"]).callId === asked.callId);
  const isOpen = decision === undefined && !callEnded;
  const disabled = !isOpen || sending;

  async function answer(choice: Exclude<PermissionDecision, "cancelled">) {
    setSending(true);
    setError(null);
    const path = `/api/threads/${event.thread}/permissions/${asked.askId}`;
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: choice }) };
    try {
      const res = await deskFetch(path, init);
      if (res.ok) return;
      setError(await res.text());
    } catch (err) {
      setError(String(err));
    }
    setSending(false);
  }

  // A daemon a command leaves behind can outlive the call, so "once" is worded as this command only.
  const allowOnce = asked.tool === "run_command" ? "Allow for this command" : "Allow once";
  let outcome: string | null = null;
  if (decision) outcome = OUTCOMES[decision];
  else if (callEnded) outcome = "Its call ended before an answer";
  return (
    <div className={isOpen ? "msg approval" : "msg approval closed"}>
      <div className="approval-why">{asked.tool} needs your approval. {asked.reason}</div>
      <pre>{asked.summary}</pre>
      <div className="approval-answers">
        <button disabled={disabled} onClick={() => void answer("allow_once")}>{allowOnce}</button>
        {!asked.once && <button disabled={disabled} onClick={() => void answer("allow_always")}>Always for this thread</button>}
        <button disabled={disabled} onClick={() => void answer("deny")}>Deny</button>
      </div>
      {outcome && <div className="notice">{outcome}</div>}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

export const approvals = definePackage({
  id: "approvals",
  slots: { "message.renderer": { type: "perm.asked", render: ApprovalCard } },
});
