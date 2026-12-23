// The agent's ask to take over its browser (GitHub issue #109): browser_type
// with askOwner puts a perm.asked in the chat, which marks the chat and its
// pane with "!" like any ask. This card draws it with Take over in place of
// Allow: taking over gives the owner the browser, then answers the ask, so
// the agent's call waits for the owner's hand back instead of going on.
import { useState } from "react";
import type { EventData, StoredEvent } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { HiddenNote, Shown } from "../../hidden.tsx";
import type { MessageRendererProps } from "../../slots.tsx";

type Asked = EventData["perm.asked"];

// The ask's tool name, as src/browser/type-tool.ts writes it.
const TAKE_OVER_ASK = "browser_take_over";

const OUTCOMES: Record<string, string> = {
  allow_once: "You took over the browser.",
  deny: "Not now.",
  cancelled: "Cancelled: the reply stopped before you answered.",
};

function decisionOf(asked: Asked, events: StoredEvent[]): string | undefined {
  const answer = events.find((event) => event.type === "perm.answered" && (event.data as EventData["perm.answered"]).askId === asked.askId);
  return (answer?.data as EventData["perm.answered"] | undefined)?.decision;
}

export function TakeOverCard({ event, events }: MessageRendererProps) {
  const asked = event.data as Asked;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Another chat's message never asks this (the tool refuses it), so a card
  // that names a peer is the peers package's.
  const isOurs = asked.tool === TAKE_OVER_ASK && asked.peer === undefined;
  if (!isOurs) return null;
  const decision = decisionOf(asked, events);
  const callEnded = events.some((each) => each.type === "tool.ended" && (each.data as EventData["tool.ended"]).callId === asked.callId);
  const isOpen = decision === undefined && !callEnded;
  const answerPath = `/api/threads/${event.thread}/permissions/${asked.askId}`;

  async function answer(takeOver: boolean) {
    setSending(true);
    setError(null);
    try {
      // Taken first, so the agent's call already finds the browser the owner's.
      if (takeOver) await postJson(`/api/threads/${event.thread}/browser/take`, {});
      await postJson(answerPath, { decision: takeOver ? "allow_once" : "deny" });
    } catch (err) {
      setError(String(err));
      setSending(false);
    }
  }

  let outcome: string | null = null;
  if (decision) outcome = OUTCOMES[decision] ?? null;
  else if (callEnded) outcome = "Its call ended before an answer.";
  return (
    <div className={isOpen ? "msg approval" : "msg approval closed"}>
      <div className="approval-why"><Shown text={asked.reason} /></div>
      <pre><Shown text={asked.summary} /></pre>
      <HiddenNote texts={[asked.reason, asked.summary]} />
      <div className="approval-answers">
        <button disabled={!isOpen || sending} onClick={() => void answer(true)}>Take over</button>
        <button disabled={!isOpen || sending} onClick={() => void answer(false)}>Not now</button>
      </div>
      {outcome && <div className="notice">{outcome}</div>}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
