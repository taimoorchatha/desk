// An imported record continued in place (#127): the chat that carries it
// stands in for it. Opening the record opens that chat, in the same tab, and
// the chat draws the record's messages above its own: the newest page first,
// earlier ones a button away. A jump to one of the record's messages (a
// search hit) loads the page around it instead.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { EventData, StoredEvent } from "../../../types.ts";
import { jumpDone, showJump, useJump } from "../../jump.ts";
import { Slot, type ChatBeforeProps } from "../../slots.tsx";
import { openThreadFrom, useThread, useThreads, type Store } from "../../store.ts";
import { withRedactions } from "./record.tsx";
import { getJson } from "./requests.ts";

// Past every cursor, so a page "before" it is the newest.
const NEWEST = Number.MAX_SAFE_INTEGER;
// How many messages a jump loads on each side of its message.
const AROUND = 100;

type Page = { messages: StoredEvent[]; next?: number | null; previous?: number | null };

// The chat that continues this record in place, if one does.
export function useInPlaceChat(store: Store, record: string): string | undefined {
  const threads = useThreads(store);
  return useMemo(() => threads.find((thread) => thread.inPlaceOf === record)?.id, [threads, record]);
}

// Shown for a moment, while the shell swaps the record's tab for its chat.
export function ToInPlaceChat({ record, chat }: { record: string; chat: string }) {
  useEffect(() => {
    openThreadFrom({ from: record, thread: chat, beside: false });
  }, [record, chat]);
  return null;
}

function inPlaceRecord(events: StoredEvent[]): string | undefined {
  const created = events.find((event) => event.type === "thread.created")?.data as EventData["thread.created"] | undefined;
  return created?.continues?.inPlace ? created.continues.record : undefined;
}

export function InPlaceHistory({ store, thread }: ChatBeforeProps) {
  const record = inPlaceRecord(useThread(store, thread));
  if (!record) return null;
  return <History store={store} record={record} />;
}

function History({ store, record }: { store: Store; record: string }) {
  const recordEvents = useThread(store, record);
  const [messages, setMessages] = useState<StoredEvent[]>([]);
  // The cursor to load the page before; null when the first message is here.
  const [previous, setPrevious] = useState<number | null>(null);
  // After a jump, the cursor the page below starts after; null when the newest is here.
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // How far the chat's list was from its bottom before a page landed above,
  // so what the reader was looking at stays where it was.
  const fromBottom = useRef<number | null>(null);
  const jump = useJump(record);
  const base = `/api/imports/records/${encodeURIComponent(record)}/messages`;
  const listOf = () => box.current?.closest(".messages") ?? null;

  async function fetchPage(query: string): Promise<Page | null> {
    try {
      return await getJson(`${base}?${query}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  function holdPlace() {
    const list = listOf();
    fromBottom.current = list ? list.scrollHeight - list.scrollTop : null;
  }

  async function loadBefore(before: number, replace: boolean) {
    const page = await fetchPage(`before=${before}`);
    if (!page) return;
    holdPlace();
    setMessages((now) => (replace ? page.messages : [...page.messages, ...now]));
    setPrevious(page.previous ?? null);
  }

  async function loadAfter(after: number) {
    const page = await fetchPage(`after=${after}`);
    if (!page) return;
    setMessages((now) => [...now, ...page.messages]);
    setNext(page.next ?? null);
  }

  async function loadAround(hit: number) {
    const [above, below] = await Promise.all([fetchPage(`before=${hit + 1}&limit=${AROUND}`), fetchPage(`after=${hit}&limit=${AROUND}`)]);
    if (!above || !below) return;
    setMessages([...above.messages, ...below.messages]);
    setPrevious(above.previous ?? null);
    setNext(below.next ?? null);
  }

  const isJumpLoaded = jump !== undefined && messages.some((event) => event.id === jump.eventId);
  useEffect(() => {
    if (!jump) void loadBefore(NEWEST, true);
  }, [record]);
  useEffect(() => {
    if (jump && !isJumpLoaded) void loadAround(jump.cursor);
  }, [jump]);
  useLayoutEffect(() => {
    const list = listOf();
    if (list && isJumpLoaded) {
      jumpDone(jump);
      showJump(list as HTMLElement, jump);
      return;
    }
    if (!list || fromBottom.current === null) return;
    list.scrollTop = list.scrollHeight - fromBottom.current;
    fromBottom.current = null;
  }, [messages]);

  const redactions = useMemo(() => recordEvents.filter((event) => event.type === "event.redacted"), [recordEvents]);
  const shown = useMemo(() => [...withRedactions(messages, redactions), ...redactions], [messages, redactions]);
  return (
    <div className="in-place-history" ref={box}>
      {previous !== null && <button className="earlier" onClick={() => void loadBefore(previous, false)}>Show earlier imported messages</button>}
      {shown.map((event) => event.type === "import.message" && (
        <div key={event.id} className="msg-mark" data-event={event.id}>
          <Slot name="message.renderer" keyedBy="import.message" props={{ event, events: shown, store }} />
        </div>
      ))}
      {error && <p className="error">{error}</p>}
      {next !== null && <button className="earlier" onClick={() => void loadAfter(next)}>Show later imported messages</button>}
      {messages.length > 0 && <div className="in-place-divider" role="separator">Continued here in desk</div>}
    </div>
  );
}
