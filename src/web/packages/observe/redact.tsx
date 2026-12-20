// The redaction card's extra line (docs/spec/observational-memory.md,
// decision 8): the observer's notes and the condensed text in force may
// quote the message being redacted, and redacting the message leaves them as
// they are. desk says which, and redacts them on the owner's Yes. Each is
// redacted where it is stored, so a branch's inherited notes go in the chat
// they came from.
import { useContext, useEffect, useState } from "react";
import { deskFetch, postJson } from "../../api.ts";
import type { EventActionProps } from "../../slots.tsx";
import { TabThreadContext } from "../../store.ts";

type Quoting = { id: string; thread: string; type: string };

const REASON = "It may quote a redacted message.";

// Only a chat with notes or a condensed part asks desk at all.
function mayBeQuoted(events: EventActionProps["events"]): boolean {
  return events.some((event) => event.type === "om.observed" || event.type === "context.compacted");
}

function sentence(quoting: Quoting[]): string {
  const notes = quoting.filter((each) => each.type !== "context.compacted").length;
  const condensed = quoting.length > notes;
  const counted = notes === 1 ? "1 observation" : `${notes} observations`;
  if (notes === 0) return "The current condensed text may quote this. Redact it too?";
  if (!condensed) return `${counted} may quote this. Redact ${notes === 1 ? "it" : "them"} too?`;
  return `${counted} and the current condensed text may quote this. Redact them too?`;
}

export function QuotingLine({ event, events }: EventActionProps) {
  const tab = useContext(TabThreadContext) ?? event.thread;
  const asks = mayBeQuoted(events);
  const [quoting, setQuoting] = useState<Quoting[]>([]);
  const [state, setState] = useState<"asking" | "busy" | "done">("asking");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!asks) return;
    let isCurrent = true;
    deskFetch(`/api/threads/${tab}/observations?event=${encodeURIComponent(event.id)}`)
      .then((res) => (res.ok ? res.json() : { quoting: [] }))
      .then((body) => isCurrent && setQuoting(Array.isArray(body.quoting) ? body.quoting : []))
      .catch(() => {});
    return () => {
      isCurrent = false;
    };
  }, [asks, tab, event.id]);
  if (quoting.length === 0) return null;
  const hadCondensed = quoting.some((each) => each.type === "context.compacted");
  if (state === "done") return <p className="notice">Redacted {hadCondensed ? "those too. The chat sends its full history until it condenses again." : "those too."}</p>;

  async function redactThem() {
    setState("busy");
    setError(null);
    // A retry after a refusal asks again only for what is left.
    let left = quoting;
    try {
      for (const each of quoting) {
        await postJson(`/api/threads/${each.thread}/redact`, { eventId: each.id, reason: REASON });
        left = left.filter((other) => other !== each);
      }
      setState("done");
    } catch (err) {
      setQuoting(left);
      setError(String(err));
      setState("asking");
    }
  }

  return (
    <p className="observe-quoting">
      {sentence(quoting)}{" "}
      <button type="button" disabled={state === "busy"} onClick={() => void redactThem()}>
        Redact {quoting.length === 1 ? "it" : "them"} too
      </button>
      {error && <span className="error"> {error}</span>}
    </p>
  );
}
