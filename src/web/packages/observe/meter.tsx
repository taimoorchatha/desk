// Observational memory's face on compaction's meter and divider
// (docs/spec/observational-memory.md, decision 11): a line in the meter's
// hover, the per-chat switch, the status, "Observations" and the count of
// suggested memories in its menu, and what a divider says the compaction did.
import { useEffect, useState } from "react";
import { CHAT_SET, type ChatSet } from "../../../compaction/chat.ts";
import { logText, observationLog } from "../../../observe/log.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { formatTokens } from "../yolo/info.ts";
import { countOf, type Observations, openObservations, readObservations, statusLine } from "./panel.tsx";
import { SUGGESTED_SECTION, suggestedCount } from "./suggested.tsx";

export const OBSERVATIONAL = "observational";
const CHARS_PER_TOKEN = 3.5;
// A dated line, as the observer writes it (DATED_LINE in src/observe/observe.ts).
const DATED_LINE = /^\s*- \(\d{1,2}:\d{2}\) \[(high|medium|low|done)\]/;

// Read from the events the page holds, so the hover needs no request. Only a
// chat with notes has the line. The Composer re-renders the meter on every
// keystroke while the page's events array stays the same, so the log is
// folded once per array rather than once per keystroke. The length is kept
// too: before the first sync the store appends to the same array in place.
const linesOf = new WeakMap<StoredEvent[], { length: number; lines: string[] }>();

export function hoverLines(events: StoredEvent[]): string[] {
  const cached = linesOf.get(events);
  if (cached?.length === events.length) return cached.lines;
  let lines: string[] = [];
  if (events.some((event) => event.type === "om.observed")) {
    const text = logText(observationLog(events));
    const observations = text.split("\n").filter((line) => DATED_LINE.test(line)).length;
    const tokens = Math.ceil(text.length / CHARS_PER_TOKEN);
    lines = [`Observational memory: ${countOf(observations)} (${formatTokens(tokens)} tokens).`];
  }
  linesOf.set(events, { length: events.length, lines });
  return lines;
}

// A chat set to observational memory that was condensed with a summary
// anyway (the package off, or the observer failing at the window) says so.
export function dividerWords(event: StoredEvent, events: StoredEvent[]): string | undefined {
  const data = event.data as EventData["context.compacted"];
  if (data.flavour === OBSERVATIONAL) return data.percent === undefined ? "Condensed into observations" : `Compacted the oldest ${data.percent}% into observations`;
  const before = events.slice(0, events.indexOf(event));
  const chosen = before.findLast((each) => each.type === CHAT_SET && (each.data as ChatSet).flavour !== undefined);
  if ((chosen?.data as ChatSet | undefined)?.flavour !== OBSERVATIONAL) return undefined;
  return "Condensed with a summary, not observations";
}

type MenuProps = { thread: string; close: () => void };

// Read as the menu opens, and again after the switch flips.
export function ObservationsMenu({ thread, close }: MenuProps) {
  const [info, setInfo] = useState<Observations | null>(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let isCurrent = true;
    readObservations(thread)
      .then((read) => isCurrent && setInfo(read))
      .catch(() => {});
    return () => {
      isCurrent = false;
    };
  }, [thread, version]);
  if (!info) return null;

  async function flip() {
    setError(null);
    try {
      await postJson(`/api/threads/${thread}/compaction`, { flavour: info!.on ? "summary" : OBSERVATIONAL });
      setVersion(version + 1);
    } catch (err) {
      setError(String(err));
    }
  }
  const hasNotes = info.on || info.observations > 0;
  return (
    <>
      <button role="menuitemcheckbox" aria-checked={info.on} onClick={() => void flip()}>Observational memory for this chat: {info.on ? "on" : "off"}</button>
      {hasNotes && <button role="menuitem" onClick={() => { close(); openObservations(thread); }}>Observations</button>}
      {info.suggested > 0 && <button role="menuitem" onClick={() => { close(); location.hash = `#settings/${SUGGESTED_SECTION}`; }}>{suggestedCount(info.suggested)}</button>}
      {info.on && <p className="compact-hint">{statusLine(info)}</p>}
      {info.failing && <p className="error">The observer is failing: {info.failing}</p>}
      {error && <p className="error">{error}</p>}
    </>
  );
}
