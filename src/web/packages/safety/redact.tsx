// Redact: when a secret leaks into a message, a command or a tool's output, blank it
// everywhere it is shown or sent to the model. It can't be undone, so a reason
// and a confirm step come first.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { branchOf, forkPoint } from "../../../branches/view.ts";
import { redactableTypes } from "../../../store/redact.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { deskFetch } from "../../api.ts";
import { definePackage, type EventActionProps, Slot } from "../../slots.tsx";
import { DEFAULT_TITLE, useStore, type Store } from "../../store.ts";
import { addCard, redactMenu } from "./redact-menu.ts";

// A tool step offers both, since its command and its output can each hold the secret.
const LABELS: Record<string, string> = { "tool.started": "Redact command", "tool.ended": "Redact output" };

type Holder = { id: string; title: string };

// An unsent edit of a message holds its words in a draft of this browser tab,
// so redacting the message clears the draft of each branch forked to edit it.
function clearEditDrafts(store: Store, message: StoredEvent) {
  if (typeof sessionStorage === "undefined" || message.type !== "msg.user") return;
  const chat = store.get().threads.get(message.thread)?.chat ?? message.thread;
  for (const thread of store.get().threads.values()) {
    const fork = thread.chat === chat ? branchOf(store.get().events.get(thread.id) ?? []) : undefined;
    if (fork?.how !== "edit") continue;
    const point = forkPoint(store.viewOf(fork.from), message.id, "edit");
    const isFork = !("refused" in point) && point.after === fork.after && point.through === fork.through;
    if (isFork) sessionStorage.removeItem(`desk.draft.${thread.id}`);
  }
}

function RedactAction({ event, events }: EventActionProps) {
  const store = useStore();
  // The reason being typed; null while the confirm step is closed.
  const [reason, setReason] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Every branch of the chat that holds this event: blanking it reaches them all.
  const [sharedBy, setSharedBy] = useState<Holder[]>([]);
  const isConfirming = reason !== null;
  useEffect(() => {
    if (!isConfirming) return;
    deskFetch(`/api/threads/${event.thread}/shared?event=${event.id}`)
      .then((res) => res.json())
      .then((body) => setSharedBy(Array.isArray(body.branches) ? body.branches : []))
      .catch(() => setSharedBy([]));
  }, [isConfirming, event.thread, event.id]);
  const isRedacted = events.some((each) => each.type === "event.redacted" && (each.data as EventData["event.redacted"]).target === event.id);
  const canRedact = !isRedacted && redactableTypes.includes(event.type);
  // The right-click menu opens this card through requestRedact, as the button
  // does, when root is inside the right-clicked message or step.
  const root = useRef<Element | null>(null);
  const keepRoot = (element: Element | null) => {
    root.current = element;
  };
  useEffect(() => {
    if (!canRedact) return;
    return addCard({ event: event.id, root, open: () => setReason((now) => now ?? "") });
  }, [canRedact, event.id]);
  if (!canRedact) return null;

  async function redact(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const body = JSON.stringify({ eventId: event.id, reason: reason ?? "" });
    try {
      const res = await deskFetch(`/api/threads/${event.thread}/redact`, { method: "POST", headers: { "content-type": "application/json" }, body });
      if (res.ok) {
        clearEditDrafts(store, event);
        setReason(null);
      } else {
        setError(await res.text());
      }
    } catch (err) {
      setError(String(err));
    }
    setBusy(false);
  }

  if (reason === null) {
    return (
      <div ref={keepRoot} className="msg safety-action">
        <button onClick={() => setReason("")}>{LABELS[event.type] ?? "Redact"}</button>
      </div>
    );
  }
  return (
    <form ref={keepRoot} className="msg confirm" onSubmit={(e) => void redact(e)}>
      This replaces the text with "[redacted]" in this chat's log, on this page and in every later request to the model, for good.
      It doesn't reach copies elsewhere: a message sent to or received from another chat, or a subtask's result sent to main (redact each copy too), files saved in checkpoints, or what the model has already received.
      desk also rewrites the backup it keeps of the log; if that fails, it says so only in its terminal.
      {sharedBy.length > 1 && (
        <p>
          This is shared by {sharedBy.length} branches of this chat ({sharedBy.map((holder) => `"${nameOf(holder, event, store)}"`).join(", ")}). Redacting it blanks it in all of them.
        </p>
      )}
      <Slot name="redact.card" props={{ event, events }} />
      <label>
        Reason
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. an API key leaked" autoFocus />
      </label>
      <div className="confirm-actions">
        <button type="submit" disabled={busy}>Redact for good</button>
        <button type="button" disabled={busy} onClick={() => setReason(null)}>Cancel</button>
      </div>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

// The chat's first thread is "main"; a branch not yet named is "New branch".
function nameOf(holder: Holder, event: StoredEvent, store: Store): string {
  const chat = store.get().threads.get(event.thread)?.chat ?? event.thread;
  if (holder.id === chat) return "main";
  return holder.title === DEFAULT_TITLE ? "New branch" : holder.title;
}

// redact.card: more lines on the confirm step, from packages whose own
// records may quote the event, such as observational memory's notes. Props
// are EventActionProps; a line's own buttons never submit the card.
export const redaction = definePackage({
  id: "redact",
  defines: { "redact.card": { kind: "many" } },
  slots: { "event.action": { render: RedactAction }, "context.menu": redactMenu },
});
