// The thread list: desk's name, New thread, every thread with its marks, the
// archived ones folded away at the bottom, a Settings link and desk's version.
// On a narrow screen everything below New thread is a drawer under the bar,
// opened by its Threads button and closed again by picking a link.
import { useState, type MouseEvent } from "react";
import type { ThreadSummary } from "../../../types.ts";
import { Logo } from "../../logo.tsx";
import type { ThreadsPanelProps } from "../../slots.tsx";
import { useThreads } from "../../store.ts";
import { NewThread } from "./new-thread.tsx";
import { SearchBox, SearchResults } from "./search.tsx";
import { ThreadRow } from "./thread-row.tsx";
import "./sidebar.css";

export function Sidebar({ store, active, defaultWorkspace, version, onThreadClick }: ThreadsPanelProps) {
  const threads = useThreads(store);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const isSearching = query.trim() !== "";
  const pick = (thread: string, e: MouseEvent) => {
    setDrawerOpen(false);
    setQuery("");
    onThreadClick?.(thread, e);
  };
  const listed = threads.filter((thread) => !thread.archived);
  const archived = threads.filter((thread) => thread.archived);
  const row = (thread: ThreadSummary) => (
    <ThreadRow key={thread.id} store={store} thread={thread} active={thread.id === active} onThreadClick={pick} />
  );

  return (
    <nav className={drawerOpen || isSearching ? "sidebar open" : "sidebar"} aria-label="Threads">
      <div className="brand">
        <Logo />
        <span>desk</span>
      </div>
      <NewThread defaultWorkspace={defaultWorkspace} />
      <SearchBox query={query} onQuery={setQuery} />
      <button className="drawer-toggle" aria-expanded={drawerOpen} onClick={() => setDrawerOpen(!drawerOpen)}>
        Threads
      </button>
      <div className="drawer">
        {isSearching && <SearchResults query={query.trim()} store={store} onPick={pick} />}
        {!isSearching && <ul>{listed.map(row)}</ul>}
        {!isSearching && archived.length > 0 && (
          <details className="archived">
            <summary>Archived ({archived.length})</summary>
            <ul>{archived.map(row)}</ul>
          </details>
        )}
        <a className="settings-link" href="#settings" onClick={() => setDrawerOpen(false)}>Settings</a>
        {version && <footer className="version">desk {version}</footer>}
      </div>
    </nav>
  );
}
