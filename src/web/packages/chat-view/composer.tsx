// The message box under a chat: Enter sends or steers, Alt+Enter queues, and
// Stop ends a running reply.
import { useState, type KeyboardEvent } from "react";
import type { Delivery, StoredEvent } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { deliveryForKey } from "../../delivery.ts";
import { Slot } from "../../slots.tsx";
import { useHeld, type Store } from "../../store.ts";

type ComposerProps = { store: Store; thread: string; running: boolean; events: StoredEvent[]; autoFocus: boolean };

export function Composer({ store, thread, running, events, autoFocus }: ComposerProps) {
  const held = useHeld(store, thread);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function post(path: string, body: unknown): Promise<boolean> {
    try {
      await postJson(path, body);
      setError(null);
      return true;
    } catch (err) {
      setError(String(err));
      return false;
    }
  }

  async function send(delivery: Delivery) {
    const message = text.trim();
    if (!message) return;
    setText("");
    const sent = await post(`/api/threads/${thread}/messages`, { text: message, clientId: crypto.randomUUID(), delivery });
    if (!sent) setText(message);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const delivery = deliveryForKey({ key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, isComposing: e.nativeEvent.isComposing });
    if (!delivery) return;
    e.preventDefault();
    void send(delivery);
  }

  function onChange(value: string) {
    setText(value);
    if (value !== "") store.typed(thread);
  }

  let hint = running
    ? "Enter steers this reply · Alt+Enter queues for after it · Shift+Enter for a new line"
    : "Enter sends · Shift+Enter for a new line";
  if (held) hint = held;
  return (
    <div className="composer">
      {error && <p className="error">{error}</p>}
      <textarea value={text} onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown} placeholder="Message desk" autoFocus={autoFocus} disabled={held !== undefined} />
      <div className="composer-bar">
        <span className="hint">{hint}</span>
        <Slot name="composer.action" props={{ thread, running, events }} />
        {running && <button onClick={() => void post(`/api/threads/${thread}/stop`, {})}>Stop</button>}
      </div>
    </div>
  );
}
