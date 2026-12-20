// Activity's Memory section (docs/spec/memory.md, decision 11): the last 20
// changes to saved memories, newest first. It reads this page's copy of the
// `memory` thread, never a chat's history, so a change shows as it happens.
// Text and chat titles come from models, so they are drawn as text only.
import { useSyncExternalStore } from "react";
import { MEMORY_THREAD, type MemoryEventData } from "../../../memory/events.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { type ClientState, type Store, threadLabel } from "../../store.ts";

export const MEMORY_CHANGES_SHOWN = 20;
const TEXT_SHOWN = 60;

type Who = "you" | "an import" | { thread: string };
export type MemoryChange = { id: string; verb: string; text: string; who: Who; at: string };

const VERBS: Record<string, string> = {
  "memory.saved": "saved",
  "memory.edited": "edited",
  "memory.reviewed": "kept",
  "memory.forgotten": "forgotten",
  "memory.restored": "restored",
};

function whoSaved(by: MemoryEventData["memory.saved"]["by"]): Who {
  if ("owner" in by) return "you";
  if ("thread" in by) return { thread: by.thread };
  return "an import";
}

// One pass in log order, so each row shows the note as it read at that change.
// A memory deleted for good has every event redacted, and is left out as the
// Settings list leaves it out.
export function memoryChanges(events: StoredEvent[]): MemoryChange[] {
  const redacted = new Set(events.filter((event) => event.type === "event.redacted").map((event) => (event.data as EventData["event.redacted"]).target));
  const purged = new Set(events.filter((event) => event.type === "memory.saved" && redacted.has(event.id)).map((event) => (event.data as { id: string }).id));
  const textOf = new Map<string, string>();
  const changes: MemoryChange[] = [];
  for (const event of events) {
    const verb = VERBS[event.type];
    if (!verb) continue;
    const data = event.data as { id: string };
    if (purged.has(data.id)) continue;
    let who: Who = "you";
    if (event.type === "memory.saved") {
      const saved = event.data as MemoryEventData["memory.saved"];
      textOf.set(saved.id, saved.text);
      who = whoSaved(saved.by);
    }
    if (event.type === "memory.edited") textOf.set(data.id, (event.data as MemoryEventData["memory.edited"]).text);
    if (event.type === "memory.forgotten") {
      const { by } = event.data as MemoryEventData["memory.forgotten"];
      if (typeof by === "object") who = "import" in by ? "an import" : { thread: by.thread };
    }
    changes.push({ id: data.id, verb, text: textOf.get(data.id) ?? "", who, at: event.at });
  }
  return changes.slice(-MEMORY_CHANGES_SHOWN).reverse();
}

// A note is shown on one line, cut by characters so an emoji is never split.
function startOf(text: string): string {
  const letters = [...text.replace(/\s+/g, " ").trim()];
  if (letters.length <= TEXT_SHOWN) return letters.join("");
  return letters.slice(0, TEXT_SHOWN).join("") + "…";
}

// An event's time is a clock string that starts with its milliseconds.
const timeOf = (at: string) => new Date(parseInt(at, 10)).toLocaleString();

function WhoText({ state, who }: { state: ClientState; who: Who }) {
  if (who === "you" || who === "an import") return <>{who}</>;
  return <a href={`#t-${who.thread}`}>{threadLabel(state, who.thread) ?? who.thread}</a>;
}

export function MemorySection({ store }: { store: Store }) {
  const snapshot = () => store.get();
  const state = useSyncExternalStore((notify) => store.subscribe(`thread:${MEMORY_THREAD}`, notify), snapshot, snapshot);
  const changes = memoryChanges(state.events.get(MEMORY_THREAD) ?? []);
  return (
    <section className="activity-section">
      <h2>Memory</h2>
      {changes.length === 0 ? (
        <p className="activity-empty">No memory has been saved or changed yet.</p>
      ) : (
        <ul className="activity-list">
          {changes.map((change, i) => (
            <li key={i}>
              {change.verb} · {startOf(change.text)} · <WhoText state={state} who={change.who} /> · {timeOf(change.at)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
