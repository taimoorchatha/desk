// An imported record, drawn as a panel of kind "record" (docs/spec/import.md,
// decisions 6 and 9). Its messages are cold: the live socket never carries
// them, so they load from desk 200 at a time, oldest first, as the reader
// scrolls. A jump to a message (a search hit) loads the page around it
// instead, with earlier pages a button away. The small events (thread.created,
// import.complete, import.hidden, redactions) come live through the store as
// any chat's do.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from "react";
import { rewritesFor } from "../../../store/redact.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { jumpDone, showJump, useJump } from "../../jump.ts";
import { Slot, type ChatPanelProps } from "../../slots.tsx";
import { useInPlaceChat, useThread } from "../../store.ts";
import { ContinueComposer, ContinueFrom, type ContinuePoint } from "./continue.tsx";
import "./import.css";
import { ContinuedIn } from "./continues.tsx";
import { ToInPlaceChat } from "./in-place.tsx";
import { countText, dateText, getJson, recordFacts } from "./requests.ts";
import { sourceName } from "./settings.tsx";

// How near the bottom, in pixels, the next page starts loading.
const NEAR_BOTTOM = 400;
// How many messages a jump loads on each side of its message.
const AROUND = 100;

type Page = { messages: StoredEvent[]; next?: number | null; previous?: number | null };

// A message redacted since its page loaded is blanked here as the log blanked it.
export function withRedactions(messages: StoredEvent[], redactions: StoredEvent[]): StoredEvent[] {
  let shown = messages;
  for (const redaction of redactions) {
    const target = shown.find((event) => event.id === (redaction.data as EventData["event.redacted"]).target);
    if (!target) continue;
    const rewrites = rewritesFor(target, shown);
    shown = shown.map((event) => (rewrites.has(event.id) ? { ...event, data: rewrites.get(event.id) } : event));
  }
  return shown;
}

// A record continued in place opens its chat instead (#127).
export function RecordPanel(props: ChatPanelProps) {
  const chat = useInPlaceChat(props.store, props.thread);
  if (chat) return <ToInPlaceChat record={props.thread} chat={chat} />;
  return <RecordView {...props} />;
}

function RecordView({ store, thread, autoFocus = true }: ChatPanelProps) {
  const events = useThread(store, thread);
  const facts = recordFacts(events);
  const [messages, setMessages] = useState<StoredEvent[]>([]);
  // The cursor the next page starts after; null once every message is here.
  const [next, setNext] = useState<number | null>(0);
  // The cursor to load the page before; null when the first message is here.
  const [previous, setPrevious] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isLoading = useRef(false);
  // Where the next load must start, kept beside isLoading: a scroll that lands
  // after a load but before React draws it still holds the old `next`, and
  // would load that page twice.
  const cursor = useRef<number | null>(0);
  // Where "Continue from here" was pressed; null carries the whole record.
  const [from, setFrom] = useState<ContinuePoint | null>(null);
  // A jump replaces what is shown, so a page asked for before it is dropped.
  const generation = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const jump = useJump(thread);

  async function fetchPage(query: string): Promise<Page | null> {
    const asked = generation.current;
    try {
      const page: Page = await getJson(`/api/imports/records/${encodeURIComponent(thread)}/messages?${query}`);
      return asked === generation.current ? page : null;
    } catch (err) {
      if (asked === generation.current) setError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  async function loadAfter(after: number) {
    const isStale = after !== cursor.current;
    if (isLoading.current || isStale) return;
    isLoading.current = true;
    const page = await fetchPage(`after=${after}`);
    if (page) {
      setMessages((now) => [...now, ...page.messages]);
      setNext(page.next ?? null);
      cursor.current = page.next ?? null;
    }
    isLoading.current = false;
  }

  // Asks for the page above the first message shown. A second click that
  // lands before the first page is drawn finds the first message changed.
  async function loadBefore(before: number) {
    if (isLoading.current) return;
    isLoading.current = true;
    const page = await fetchPage(`before=${before}`);
    if (page) {
      setMessages((now) => (now[0]?.cursor === before ? [...page.messages, ...now] : now));
      setPrevious(page.previous ?? null);
    }
    isLoading.current = false;
  }

  // The messages up to and including the hit, and those after it.
  async function loadAround(hit: number) {
    const mine = ++generation.current;
    cursor.current = null;
    isLoading.current = true;
    const [above, below] = await Promise.all([fetchPage(`before=${hit + 1}&limit=${AROUND}`), fetchPage(`after=${hit}&limit=${AROUND}`)]);
    // A newer jump owns the loading now.
    if (mine !== generation.current) return;
    isLoading.current = false;
    if (!above || !below) return;
    setMessages([...above.messages, ...below.messages]);
    setPrevious(above.previous ?? null);
    setNext(below.next ?? null);
    cursor.current = below.next ?? null;
  }

  const isJumpLoaded = jump !== undefined && messages.some((event) => event.id === jump.eventId);
  useEffect(() => {
    if (!jump) void loadAfter(0);
  }, []);
  useEffect(() => {
    if (jump && !isJumpLoaded) void loadAround(jump.cursor);
  }, [jump]);
  useLayoutEffect(() => {
    if (!isJumpLoaded || !box.current) return;
    // Taken first, so a row that makes marking throw can't leave the jump
    // waiting to throw again each time this record opens.
    jumpDone(jump);
    showJump(box.current, jump);
  });
  // A record imported again after it grew says so with a newer import.complete.
  // Checked again when a load lands too, since the newer count may arrive
  // while a page is in flight. A load that adds nothing changes no dep, so
  // this can't loop.
  useEffect(() => {
    const isAllLoaded = next === null && previous === null && messages.length > 0;
    const hasGrown = (facts.messages ?? 0) > messages.length;
    if (!isAllLoaded || !hasGrown || isLoading.current) return;
    cursor.current = messages.at(-1)!.cursor;
    void loadAfter(cursor.current);
  }, [facts.messages, next, previous, messages.length]);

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
      <div className="messages record-messages" ref={box} onScroll={onScroll}>
        {previous !== null && <button className="earlier" onClick={() => void loadBefore(previous)}>Show earlier messages</button>}
        <ContinueFrom.Provider value={setFrom}>
          {/* The mark a jump finds a message by, as a chat's rows have it. */}
          {shown.map((event) => event.type === "import.message" && (
            <div key={event.id} className="msg-mark" data-event={event.id}>
              <Slot name="message.renderer" keyedBy="import.message" props={{ event, events: shown, store }} />
            </div>
          ))}
        </ContinueFrom.Provider>
        {error && <p className="error">{error}</p>}
        {hasMore && <button className="earlier" onClick={() => void loadAfter(next)}>Show more messages</button>}
      </div>
      {!facts.isHidden && facts.messages !== undefined && <ContinueComposer thread={thread} autoFocus={autoFocus} from={from} onLeaveFrom={() => setFrom(null)} />}
    </>
  );
}
