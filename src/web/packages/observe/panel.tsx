// The Observations panel (docs/spec/observational-memory.md, decision 11):
// the chat's notes as the observer wrote them, newest last, as plain text,
// never HTML (invariant 6). Opened from the meter's menu, above the chat,
// and read again whenever a pass, a reflection or a failure lands.
import { type KeyboardEvent, useEffect, useState, useSyncExternalStore } from "react";
import { deskFetch } from "../../api.ts";
import type { ChatHeaderProps } from "../../slots.tsx";
import { useStore, useView } from "../../store.ts";
import { formatTokens } from "../yolo/info.ts";
import "./panel.css";

// What GET /api/threads/:id/observations answers (src/http/observe.ts).
export type Observations = {
  on: boolean;
  text: string;
  observations: number;
  tokens: number;
  unobserved: number;
  condenseAt: number;
  failures: { what: string; reason: string }[];
  failing?: string;
};

export async function readObservations(thread: string): Promise<Observations> {
  const res = await deskFetch(`/api/threads/${thread}/observations`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export const countOf = (observations: number) => (observations === 1 ? "1 observation" : `${observations} observations`);

export function statusLine(info: Observations): string {
  const behind = info.unobserved > 0 ? `; ${formatTokens(info.unobserved)} tokens not observed yet` : "";
  return `${countOf(info.observations)} (${formatTokens(info.tokens)} tokens)${behind}. Condenses at ${formatTokens(info.condenseAt)} word-for-word tokens.`;
}

// Which chats have the panel open, for every pane that shows them.
const openFor = new Set<string>();
const listeners = new Set<() => void>();
function setOpen(thread: string, isOpen: boolean) {
  if (isOpen) openFor.add(thread);
  else openFor.delete(thread);
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function openObservations(thread: string) {
  setOpen(thread, true);
}

export function ObservationsHeader({ thread }: ChatHeaderProps) {
  const isOpen = useSyncExternalStore(subscribe, () => openFor.has(thread), () => openFor.has(thread));
  return isOpen ? <ObservationsPanel thread={thread} /> : null;
}

const changesNotes = (type: string) => type.startsWith("om.") || type === "event.redacted";

function ObservationsPanel({ thread }: { thread: string }) {
  const events = useView(useStore(), thread);
  const newest = events.findLast((event) => changesNotes(event.type))?.id;
  const [info, setInfo] = useState<Observations | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let isCurrent = true;
    readObservations(thread)
      .then((read) => {
        if (!isCurrent) return;
        setInfo(read);
        setError(null);
      })
      .catch((err) => isCurrent && setError(String(err)));
    return () => {
      isCurrent = false;
    };
  }, [thread, newest]);

  const close = () => setOpen(thread, false);
  const closeOnEsc = (e: KeyboardEvent) => e.key === "Escape" && close();
  return (
    <section className="observations-panel" aria-label="Observations" onKeyDown={closeOnEsc}>
      <div className="observations-head">
        <strong>Observations</strong>
        {info && <span className="observations-status">{statusLine(info)}</span>}
        <button className="observations-close" aria-label="Close observations" onClick={close}>×</button>
      </div>
      {info?.failing && <p className="error">The observer is failing: {info.failing}</p>}
      {error && <p className="error">{error}</p>}
      {info && info.text === "" && <p className="observations-status">No observations yet. The observer writes its first notes once the chat has grown by a few thousand tokens.</p>}
      {info && info.text !== "" && <div className="observations-text">{info.text}</div>}
    </section>
  );
}
