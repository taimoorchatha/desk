// An imported record continued in place (#127): the chat that carries it
// stands in for it. Opening the record opens that chat, in the same tab, and
// the chat draws the record's messages above its own: the newest page first,
// earlier ones a button away, and below "Continued here in desk" what a
// later import added. A jump to one of the record's messages (a search hit)
// loads the page around it instead.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { EventData, StoredEvent } from "../../../types.ts";
import { jumpDone, showJump, useJump } from "../../jump.ts";
import { Slot, type ChatBeforeProps } from "../../slots.tsx";
import { inPlaceChatOf, openThreadFrom, useThread, type Store } from "../../store.ts";
import { withRedactions } from "./record.tsx";
import { getJson } from "./requests.ts";

// Past every cursor, so a page "before" it is the newest.
const NEWEST = Number.MAX_SAFE_INTEGER;
// How many messages a jump loads on each side of its message.
const AROUND = 100;

type Page = { messages: StoredEvent[]; next?: number | null; previous?: number | null; through?: number | null };
type Continues = NonNullable<EventData["thread.created"]["continues"]>;

// The chat that continues this record in place, if one does. A string
// snapshot, so other threads' events don't re-render the caller.
export function useInPlaceChat(store: Store, record: string): string | undefined {
  const snapshot = () => inPlaceChatOf(store.get(), record);
  return useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
}

// Shown for a moment, while the shell swaps the record's tab for its chat:
// the shell shows the record in its chat's tab, or a tab of its own when the
// chat has none, and a record already open when its chat is made is swapped too.
export function ToInPlaceChat({ record, chat }: { record: string; chat: string }) {
  useEffect(() => {
    openThreadFrom({ from: record, thread: chat, beside: false });
  }, [record, chat]);
  return null;
}

function inPlaceContinues(events: StoredEvent[]): Continues | undefined {
  const created = events.find((event) => event.type === "thread.created")?.data as EventData["thread.created"] | undefined;
  return created?.continues?.inPlace ? created.continues : undefined;
}

export function InPlaceHistory({ store, thread, atStart, showStart }: ChatBeforeProps) {
  const continues = inPlaceContinues(useThread(store, thread));
  if (!continues) return null;
  return <History store={store} record={continues.record} through={continues.through} atStart={atStart} showStart={showStart} />;
}

// through: the last of the record's messages the chat carried.
type HistoryProps = { store: Store; record: string; through: string; atStart: boolean; showStart: () => void };

// Mounted while the chat shows only its newest rows too, so a jump to one of
// the record's messages is taken there: it opens the chat's window from the
// start, and lands once the page around the message is drawn. Messages a
// later import added to the record come below the divider, since the chat
// never saw them.
function History({ store, record, through, atStart, showStart }: HistoryProps) {
  const recordEvents = useThread(store, record);
  const [messages, setMessages] = useState<StoredEvent[]>([]);
  // The cursor to load the page before; null when the first message is here.
  const [previous, setPrevious] = useState<number | null>(null);
  // After a jump, the cursor the page below starts after; null when the newest is here.
  const [next, setNext] = useState<number | null>(null);
  // The cursor of `through`, which each page says; null until one arrives.
  const [throughAt, setThroughAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isLoading = useRef(false);
  // A jump replaces what is shown, so a page asked for before it is dropped.
  const generation = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  // How far the chat's list was from its bottom before a page landed above,
  // so what the reader was looking at stays where it was.
  const fromBottom = useRef<number | null>(null);
  const jump = useJump(record);
  const base = `/api/imports/records/${encodeURIComponent(record)}/messages?through=${encodeURIComponent(through)}`;
  const listOf = () => box.current?.closest(".messages") ?? null;

  async function fetchPage(query: string): Promise<Page | null> {
    const asked = generation.current;
    try {
      const page: Page = await getJson(`${base}&${query}`);
      if (asked !== generation.current) return null;
      setThroughAt(page.through ?? null);
      return page;
    } catch (err) {
      if (asked === generation.current) setError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  function holdPlace() {
    const list = listOf();
    fromBottom.current = list ? list.scrollHeight - list.scrollTop : null;
  }

  // Each load below starts in the jump generation it was asked in; once a
  // jump starts, it owns the loading, and what the load brings is dropped.
  async function loadNewest() {
    const mine = generation.current;
    isLoading.current = true;
    const page = await fetchPage(`before=${NEWEST}`);
    if (mine !== generation.current) return;
    isLoading.current = false;
    if (!page) return;
    setMessages(page.messages);
    setPrevious(page.previous ?? null);
  }

  // Asks for the page above the first message shown. A second click that
  // lands before the first page is drawn finds the first message changed.
  async function loadBefore(before: number) {
    if (isLoading.current) return;
    const mine = generation.current;
    isLoading.current = true;
    const page = await fetchPage(`before=${before}`);
    if (mine !== generation.current) return;
    isLoading.current = false;
    if (!page) return;
    holdPlace();
    setMessages((now) => (now[0]?.cursor === before ? [...page.messages, ...now] : now));
    setPrevious(page.previous ?? null);
  }

  async function loadAfter(after: number) {
    if (isLoading.current) return;
    const mine = generation.current;
    isLoading.current = true;
    const page = await fetchPage(`after=${after}`);
    if (mine !== generation.current) return;
    isLoading.current = false;
    if (!page) return;
    setMessages((now) => (now.at(-1)?.cursor === after ? [...now, ...page.messages] : now));
    setNext(page.next ?? null);
  }

  // The messages up to and including the hit, and those after it.
  async function loadAround(hit: number) {
    const mine = ++generation.current;
    isLoading.current = true;
    const [above, below] = await Promise.all([fetchPage(`before=${hit + 1}&limit=${AROUND}`), fetchPage(`after=${hit}&limit=${AROUND}`)]);
    // A newer jump owns the loading now.
    if (mine !== generation.current) return;
    isLoading.current = false;
    if (!above || !below) return;
    setMessages([...above.messages, ...below.messages]);
    setPrevious(above.previous ?? null);
    setNext(below.next ?? null);
  }

  const isJumpLoaded = jump !== undefined && messages.some((event) => event.id === jump.eventId);
  useEffect(() => {
    if (!jump) void loadNewest();
  }, [record]);
  useEffect(() => {
    if (jump && !isJumpLoaded) void loadAround(jump.cursor);
  }, [jump]);
  useEffect(() => {
    if (jump && !atStart) showStart();
  }, [jump, atStart]);
  // Every render, as the record view's: a hit on a message already drawn
  // changes nothing else here.
  useLayoutEffect(() => {
    const list = listOf();
    if (!list) return;
    if (isJumpLoaded) {
      // Taken first, so a row that makes marking throw can't leave the jump
      // waiting to throw again each time this chat opens.
      jumpDone(jump);
      showJump(list as HTMLElement, jump);
      return;
    }
    if (fromBottom.current === null) return;
    list.scrollTop = list.scrollHeight - fromBottom.current;
    fromBottom.current = null;
  });

  const redactions = useMemo(() => recordEvents.filter((event) => event.type === "event.redacted"), [recordEvents]);
  const shown = useMemo(() => [...withRedactions(messages, redactions), ...redactions], [messages, redactions]);
  if (!atStart) return null;
  const isLater = (event: StoredEvent) => throughAt !== null && event.cursor > throughAt;
  const rows = (later: boolean) =>
    shown.map((event) => event.type === "import.message" && isLater(event) === later && (
      <div key={event.id} className="msg-mark" data-event={event.id}>
        <Slot name="message.renderer" keyedBy="import.message" props={{ event, events: shown, store }} />
      </div>
    ));
  const hasLater = messages.some(isLater);
  const showLater = next !== null && <button className="earlier" onClick={() => void loadAfter(next)}>Show later imported messages</button>;
  return (
    <div className="in-place-history" ref={box}>
      {previous !== null && <button className="earlier" onClick={() => void loadBefore(previous)}>Show earlier imported messages</button>}
      {rows(false)}
      {!hasLater && showLater}
      {messages.length > 0 && <div className="in-place-divider" role="separator">Continued here in desk</div>}
      {hasLater && <p className="notice in-place-later">Imported later, after this chat began: it hasn't seen these.</p>}
      {rows(true)}
      {hasLater && showLater}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
