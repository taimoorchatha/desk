// "When a chat under this one finishes" (docs/spec/child-chats.md, decision
// 13): the owner fixes what happens when a chat a model started here finishes
// with nobody waiting, or lets a worker decide. Behind a "⋯" in the parent's
// header line, and the header says the choice when it isn't the worker's, so
// a chat that continues on its own is never invisible. Only the owner's
// guarded route writes the choice, as a children.when_done event.
import { useState, useSyncExternalStore } from "react";
import type { StoredEvent } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { useStore } from "../../store.ts";

type Mode = "worker" | "note" | "continue" | "notify";

const CHOICES: [Mode, string][] = [
  ["worker", "Let a worker decide"],
  ["note", "Always a note"],
  ["continue", "Always continue"],
  ["notify", "Always notify me"],
];
const WORDS: Record<Mode, string> = { worker: "", note: "↳ notes only", continue: "↳ continues on its own", notify: "↳ notifies you" };

// The chat's newest choice. With none, the worker decides: settings.json's
// own default isn't something the page reads.
export function modeOf(events: StoredEvent[] | undefined): Mode {
  const chosen = events?.findLast((event) => event.type === "children.when_done");
  return (chosen?.data as { mode: Mode } | undefined)?.mode ?? "worker";
}

export function WhenDone({ thread }: { thread: string }) {
  const store = useStore();
  const [isOpen, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const snapshot = () => modeOf(store.get().events.get(thread));
  const mode = useSyncExternalStore((fn) => store.subscribe(`thread:${thread}`, fn), snapshot, snapshot);

  // The header's word changes when the event comes back over the live socket.
  async function choose(whenDone: Mode) {
    setOpen(false);
    try {
      await postJson(`/api/threads/${thread}/children`, { whenDone });
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  }

  return (
    <>
      {WORDS[mode] && <span>{WORDS[mode]}</span>}
      <span className="when-done">
        <button className="link" aria-label="When a chat under this one finishes" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>⋯</button>
        {isOpen && (
          <span className="when-done-menu" role="menu" aria-label="When a chat under this one finishes">
            <span>When a chat under this one finishes</span>
            {CHOICES.map(([value, label]) => (
              <button key={value} role="menuitemradio" aria-checked={mode === value} onClick={() => void choose(value)}>
                {mode === value ? "✓ " : ""}{label}
              </button>
            ))}
          </span>
        )}
      </span>
      {error && <span className="error" role="alert">{error}</span>}
    </>
  );
}
