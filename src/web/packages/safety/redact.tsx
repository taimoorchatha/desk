// Redact: when a secret leaks into a message, a command or a tool's output, blank it
// everywhere it is shown or sent to the model. It can't be undone, so a reason
// and a confirm step come first.
import { useState, type FormEvent } from "react";
import { redactableTypes } from "../../../store/redact.ts";
import type { EventData } from "../../../types.ts";
import { deskFetch } from "../../api.ts";
import { definePackage, type EventActionProps } from "../../slots.tsx";

// A tool step offers both, since its command and its output can each hold the secret.
const LABELS: Record<string, string> = { "tool.started": "Redact command", "tool.ended": "Redact output" };

function RedactAction({ event, events }: EventActionProps) {
  // The reason being typed; null while the confirm step is closed.
  const [reason, setReason] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isRedacted = events.some((each) => each.type === "event.redacted" && (each.data as EventData["event.redacted"]).target === event.id);
  if (isRedacted || !redactableTypes.includes(event.type)) return null;

  async function redact(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const body = JSON.stringify({ eventId: event.id, reason: reason ?? "" });
    try {
      const res = await deskFetch(`/api/threads/${event.thread}/redact`, { method: "POST", headers: { "content-type": "application/json" }, body });
      if (res.ok) setReason(null);
      else setError(await res.text());
    } catch (err) {
      setError(String(err));
    }
    setBusy(false);
  }

  if (reason === null) {
    return (
      <div className="msg safety-action">
        <button onClick={() => setReason("")}>{LABELS[event.type] ?? "Redact"}</button>
      </div>
    );
  }
  return (
    <form className="msg confirm" onSubmit={(e) => void redact(e)}>
      This replaces the text with "[redacted]" everywhere it is shown or sent to the model, for good.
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

export const redaction = definePackage({
  id: "redact",
  slots: { "event.action": { render: RedactAction } },
});
