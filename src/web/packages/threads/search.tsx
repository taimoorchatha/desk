// Searching every thread: a box under New thread, and while it holds words the
// matches stand in for the thread list. Mod+Shift+F focuses the box.
import { useEffect, useState, type KeyboardEvent, type MouseEvent } from "react";
import { deskFetch } from "../../api.ts";
import type { Command, Keybinding } from "../../slots.tsx";
import { useThreadLabel, type Store } from "../../store.ts";
import { isNarrowWindow, isSidebarHidden, setSidebarHidden } from "./sidebar-hide.tsx";

const BOX_LABEL = "Search threads";
const TYPING_PAUSE_MS = 250;

type Hit = { thread: string; eventId: string; snippet: string };
// What the server said about `query`; a newer query makes it stale.
type Found = { query: string; hits: Hit[] } | { query: string; problem: string };

async function loadHits(query: string): Promise<Found> {
  try {
    const res = await deskFetch(`/api/search?q=${encodeURIComponent(query)}`);
    if (!res.ok) return { query, problem: (await res.text()) || "Search failed." };
    return { query, hits: await res.json() };
  } catch {
    return { query, problem: "Can't reach desk. Is it running?" };
  }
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

function HitRow({ store, hit, onPick }: { store: Store; hit: Hit; onPick: Pick }) {
  const title = useThreadLabel(store, hit.thread);
  return (
    <li>
      <a href={`#t-${hit.thread}`} onClick={(e) => onPick(hit.thread, e)}>
        <span className="hit-title">{title}</span>
        <span className="hit-snippet">{hit.snippet}</span>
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
  if (found.hits.length === 0) return <p className="notice" role="status">No matches.</p>;
  return (
    <ul aria-label="Search results">
      {found.hits.map((hit) => <HitRow key={hit.eventId} store={store} hit={hit} onPick={onPick} />)}
    </ul>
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
