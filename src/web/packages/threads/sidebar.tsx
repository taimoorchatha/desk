// The thread list: desk's name, New thread, every thread with its marks, the
// archived ones folded away at the bottom, a Settings link and desk's version.
// On a narrow screen everything below New thread is a drawer under the bar,
// opened by its Threads button and closed again by picking a link.
import { useEffect, useState, type MouseEvent } from "react";
import type { ThreadSummary } from "../../../types.ts";
import { Logo } from "../../logo.tsx";
import type { ThreadsPanelProps } from "../../slots.tsx";
import { useThreads, type Store } from "../../store.ts";
import { NewThread } from "./new-thread.tsx";
import { SearchBox, SearchResults } from "./search.tsx";
import { ThreadRow } from "./thread-row.tsx";
import "./sidebar.css";

// The chat's first thread: not a branch, and not a side question of one.
const isChatRoot = (thread: ThreadSummary) => (thread.chat ?? thread.id) === thread.id;

const lastBranchKey = (chat: string) => `desk.lastBranch.${chat}`;

// A chat is one row; clicking it goes back to the branch you last viewed, if it still exists.
function lastBranchOf(store: Store, chat: string): string {
  if (typeof localStorage === "undefined") return chat;
  const last = localStorage.getItem(lastBranchKey(chat));
  return last !== null && store.get().threads.has(last) ? last : chat;
}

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
  // Archiving a chat hides it with all its branches, so only first threads are listed.
  const chats = threads.filter(isChatRoot);
  const listed = chats.filter((thread) => !thread.archived);
  const archived = chats.filter((thread) => thread.archived);
  const activeSummary = threads.find((thread) => thread.id === active);
  const activeChat = activeSummary?.chat ?? active;
  useEffect(() => {
    const isBranchOfChat = activeSummary !== undefined && activeSummary.kind !== "btw";
    if (isBranchOfChat && typeof localStorage !== "undefined") localStorage.setItem(lastBranchKey(activeChat!), activeSummary.id);
  }, [activeSummary?.id, activeSummary?.kind, activeChat]);
  const pickChat = (chat: string, e: MouseEvent) => {
    const branch = lastBranchOf(store, chat);
    // The link would open the chat's first thread, whatever this click opens.
    if (branch !== chat) e.preventDefault();
    pick(branch, e);
  };
  const row = (thread: ThreadSummary) => (
    <ThreadRow key={thread.id} store={store} thread={thread} active={thread.id === activeChat} onThreadClick={pickChat} />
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
