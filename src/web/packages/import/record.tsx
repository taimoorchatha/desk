// An imported record, drawn as a panel of kind "record" (docs/spec/import.md,
// decisions 6 and 9). Its messages are cold: the live socket never carries
// them, so they load from desk 200 at a time, oldest first, as the reader
// scrolls. The small events (thread.created, import.complete, import.hidden,
// redactions) come live through the store as any chat's do.
import { useEffect, useMemo, useRef, useState, type UIEvent } from "react";
import { rewritesFor } from "../../../store/redact.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { Slot, type ChatPanelProps } from "../../slots.tsx";
import { useThread } from "../../store.ts";
import { ContinueComposer, ContinueFrom, type ContinuePoint } from "./continue.tsx";
import "./import.css";
import { ContinuedIn } from "./continues.tsx";
import { countText, dateText, getJson, recordFacts } from "./requests.ts";
import { sourceName } from "./settings.tsx";

// How near the bottom, in pixels, the next page starts loading.
const NEAR_BOTTOM = 400;

// A message redacted since its page loaded is blanked here as the log blanked it.
function withRedactions(messages: StoredEvent[], redactions: StoredEvent[]): StoredEvent[] {
  let shown = messages;
  for (const redaction of redactions) {
    const target = shown.find((event) => event.id === (redaction.data as EventData["event.redacted"]).target);
    if (!target) continue;
    const rewrites = rewritesFor(target, shown);
    shown = shown.map((event) => (rewrites.has(event.id) ? { ...event, data: rewrites.get(event.id) } : event));
  }
  return shown;
}

export function RecordPanel({ store, thread, autoFocus = true }: ChatPanelProps) {
  const events = useThread(store, thread);
  const facts = recordFacts(events);
  const [messages, setMessages] = useState<StoredEvent[]>([]);
  // The cursor the next page starts after; null once every message is here.
  const [next, setNext] = useState<number | null>(0);
  const [error, setError] = useState<string | null>(null);
  const isLoading = useRef(false);
  // Where the next load must start, kept beside isLoading: a scroll that lands
  // after a load but before React draws it still holds the old `next`, and
  // would load that page twice.
  const cursor = useRef<number | null>(0);
  // Where "Continue from here" was pressed; null carries the whole record.
  const [from, setFrom] = useState<ContinuePoint | null>(null);

  async function loadAfter(after: number) {
    const isStale = after !== cursor.current;
    if (isLoading.current || isStale) return;
    isLoading.current = true;
    try {
      const page = await getJson(`/api/imports/records/${encodeURIComponent(thread)}/messages?after=${after}`);
      setMessages((now) => [...now, ...page.messages]);
      setNext(page.next);
      cursor.current = page.next;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    isLoading.current = false;
  }
  useEffect(() => {
    void loadAfter(0);
  }, []);
  // A record imported again after it grew says so with a newer import.complete.
  // Checked again when a load lands too, since the newer count may arrive
  // while a page is in flight. A load that adds nothing changes no dep, so
  // this can't loop.
  useEffect(() => {
    const isAllLoaded = next === null && messages.length > 0;
    const hasGrown = (facts.messages ?? 0) > messages.length;
    if (!isAllLoaded || !hasGrown || isLoading.current) return;
    cursor.current = messages.at(-1)!.cursor;
    void loadAfter(cursor.current);
  }, [facts.messages, next, messages.length]);

  function onScroll(e: UIEvent<HTMLDivElement>) {
    const view = e.currentTarget;
    const isNearBottom = view.scrollHeight - view.scrollTop - view.clientHeight < NEAR_BOTTOM;
    if (isNearBottom && next !== null) void loadAfter(next);
  }

  const redactions = useMemo(() => events.filter((event) => event.type === "event.redacted"), [events]);
  // The renderers see the redactions too, so Redact knows what is already blanked.
  const shown = useMemo(() => [...withRedactions(messages, redactions), ...redactions], [messages, redactions]);
  // Before the first page arrives there is nothing to show more of.
  const hasMore = next !== null && messages.length > 0;
  const imported = facts.imported;
  const source = imported ? sourceName(imported.source) : "another tool";
  const header = [`Imported from ${source}`, dateText(imported?.createdAt ?? imported?.updatedAt), facts.messages === undefined ? "" : countText(facts.messages, "message")];
  return (
    <>
      <div className="record-header">
        <p className="notice">{header.filter(Boolean).join(" · ")}</p>
        <ContinuedIn store={store} record={thread} />
        {facts.isHidden && <p className="notice">This chat's import was undone. Restore it in Settings, Import, to continue it.</p>}
        {facts.messages === undefined && <p className="notice">This chat is still being imported.</p>}
      </div>
      <div className="messages record-messages" onScroll={onScroll}>
        <ContinueFrom.Provider value={setFrom}>
          {shown.map((event) => event.type === "import.message" && <Slot key={event.id} name="message.renderer" keyedBy="import.message" props={{ event, events: shown, store }} />)}
        </ContinueFrom.Provider>
        {error && <p className="error">{error}</p>}
        {hasMore && <button className="earlier" onClick={() => void loadAfter(next)}>Show more messages</button>}
      </div>
      {!facts.isHidden && facts.messages !== undefined && <ContinueComposer thread={thread} autoFocus={autoFocus} from={from} onLeaveFrom={() => setFrom(null)} />}
    </>
  );
}
