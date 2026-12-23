// Searching every chat: a box under New thread, and while it holds words the
// matches stand in for the thread list: the chats whose title matches first,
// then the messages that hold the words. Mod+Shift+F and the palette focus the
// box from anywhere, a page such as Settings included. A message opens its chat
// scrolled to it, with the words marked (src/web/jump.ts).
import { Fragment, useEffect, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { SearchHit, TitleHit } from "../../../search/index.ts";
import { deskFetch } from "../../api.ts";
import { jumpTo } from "../../jump.ts";
import type { Command, Keybinding } from "../../slots.tsx";
import { useThreadLabel, type Store } from "../../store.ts";
import "./search.css";
import { isNarrowWindow, isSidebarHidden, setSidebarHidden } from "./sidebar-hide.tsx";

const BOX_LABEL = "Search threads";
const TYPING_PAUSE_MS = 250;

// What the server said about `query`; a newer query makes it stale.
type Found = { query: string; titles: TitleHit[]; messages: SearchHit[] } | { query: string; problem: string };

async function loadHits(query: string): Promise<Found> {
  try {
    const res = await deskFetch(`/api/search?q=${encodeURIComponent(query)}`);
    if (!res.ok) return { query, problem: (await res.text()) || "Search failed." };
    const { titles, messages } = await res.json();
    return { query, titles, messages };
  } catch {
    return { query, problem: "Can't reach desk. Is it running?" };
  }
}

// The words as the server reads them: split at spaces, any case.
function wordsOf(query: string): string[] {
  return query.split(/\s+/).filter((word) => word !== "");
}

// The text with each word in a <mark>, built as text nodes, never as HTML.
function marked(text: string, words: string[]): ReactNode {
  const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escaped.length === 0) return text;
  const parts = text.split(new RegExp(`(${escaped.join("|")})`, "gi"));
  // split with one group puts the matches at the odd places.
  return parts.map((part, at) => (at % 2 === 1 ? <mark key={at}>{part}</mark> : <Fragment key={at}>{part}</Fragment>));
}

function dateText(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export function SearchBox({ query, onQuery }: { query: string; onQuery: (query: string) => void }) {
  const clearOnEscape = (e: KeyboardEvent) => {
    if (e.key === "Escape") onQuery("");
  };
  return (
    <input
      className="thread-search"
      type="search"
      aria-label={BOX_LABEL}
      placeholder="Search threads"
      value={query}
      onChange={(e) => onQuery(e.target.value)}
      onKeyDown={clearOnEscape}
    />
  );
}

type Pick = (thread: string, e: MouseEvent) => void;

function TitleRow({ hit, words, onPick }: { hit: TitleHit; words: string[]; onPick: Pick }) {
  return (
    <li>
      <a href={`#t-${hit.thread}`} onClick={(e) => onPick(hit.thread, e)}>
        <span className="hit-title">{marked(hit.title, words)}</span>
        <span className="hit-date">{dateText(hit.at)}</span>
      </a>
    </li>
  );
}

function MessageRow({ store, hit, words, onPick }: { store: Store; hit: SearchHit; words: string[]; onPick: Pick }) {
  const title = useThreadLabel(store, hit.thread);
  // Asked before the chat opens, so a chat that mounts now finds it waiting.
  const open = (e: MouseEvent) => {
    jumpTo({ thread: hit.thread, eventId: hit.eventId, cursor: hit.cursor, words });
    onPick(hit.thread, e);
  };
  return (
    <li>
      <a href={`#t-${hit.thread}`} onClick={open}>
        <span className="hit-title">{title}</span>
        <span className="hit-snippet">{marked(hit.snippet, words)}</span>
        <span className="hit-date">{dateText(hit.at)}</span>
      </a>
    </li>
  );
}

export function SearchResults({ query, store, onPick }: { query: string; store: Store; onPick: Pick }) {
  const [found, setFound] = useState<Found | null>(null);
  useEffect(() => {
    let isStale = false;
    const timer = setTimeout(async () => {
      const result = await loadHits(query);
      if (!isStale) setFound(result);
    }, TYPING_PAUSE_MS);
    return () => {
      isStale = true;
      clearTimeout(timer);
    };
  }, [query]);

  if (found?.query !== query) return <p className="notice" role="status">Searching…</p>;
  if ("problem" in found) return <p className="error" role="alert">{found.problem}</p>;
  const isEmpty = found.titles.length === 0 && found.messages.length === 0;
  if (isEmpty) return <p className="notice" role="status">No matches.</p>;
  const words = wordsOf(query);
  return (
    <div className="search-results" aria-label="Search results" role="region">
      {found.titles.length > 0 && <h3 className="hit-group">Chats</h3>}
      {found.titles.length > 0 && (
        <ul aria-label="Chats by title">
          {found.titles.map((hit) => <TitleRow key={hit.thread} hit={hit} words={words} onPick={onPick} />)}
        </ul>
      )}
      {found.messages.length > 0 && <h3 className="hit-group">Messages</h3>}
      {found.messages.length > 0 && (
        <ul aria-label="Messages">
          {found.messages.map((hit) => <MessageRow key={hit.eventId} store={store} hit={hit} words={words} onPick={onPick} />)}
        </ul>
      )}
    </div>
  );
}

export const searchCommand: Command = {
  id: "threads.search",
  title: BOX_LABEL,
  // After the palette closes, which gives focus back to where it was.
  run: async () => {
    // The box is part of the list, so a hidden list comes back first. Under
    // 700 px the box is in the top bar, and the hidden choice waits for a wide window.
    if (isSidebarHidden() && !isNarrowWindow()) setSidebarHidden(false);
    setTimeout(() => document.querySelector<HTMLInputElement>(`input[aria-label="${BOX_LABEL}"]`)?.focus(), 0);
  },
};

export const searchKeys: Keybinding[] = [{ keys: "Mod+Shift+F", command: searchCommand.id, inInputs: true }];
