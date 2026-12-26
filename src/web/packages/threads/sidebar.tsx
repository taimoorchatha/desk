// The thread list: desk's name, New thread, a "Needs you (N)" filter while a
// chat needs the owner, the pinned chats, every other thread with its marks,
// the archived ones folded away at the bottom, a Settings link and desk's version.
// Under 700 px, where the panes become a list of rows (docs/spec/mobile.md),
// everything below New thread is a drawer under a top bar, opened by its
// Threads button and closed again by picking a link; the bar's Commands button
// opens the palette, which a phone has no keys for.
import { memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import type { ThreadSummary } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { THREAD_DRAG_TYPE } from "../../drag.ts";
import { commandById, threadInUrl } from "../../keys.ts";
import { Logo } from "../../logo.tsx";
import { contributionsOf, Slot, useRegistry, type ThreadsPanelProps } from "../../slots.tsx";
import { useThreads, type Store } from "../../store.ts";
import { useAnyFinished } from "../children/finished.tsx";
import { FamilyLine } from "../children/line.tsx";
import { ancestorsOf, buildTree, familyOf, hasOpenAsk, listedThreads } from "../children/tree.ts";
import { chatNeed } from "../needs-you/need.ts";
import { underChoices } from "../children/under.ts";
import { useMenuRequests } from "./menu.ts";
import { NewThread, type Under } from "./new-thread.tsx";
import { orderAt, pinnedChats, withoutPinned } from "./pinned.ts";
import { SearchBox, SearchResults } from "./search.tsx";
import { CollapsedSidebar, HideControl, outOfSightReasons, setDrawerOpen, setSidebarHidden, useDrawerOpen, useNarrow, useSidebarHidden } from "./sidebar-hide.tsx";
import { ThreadRow } from "./thread-row.tsx";
import "./sidebar.css";

const lastBranchKey = (chat: string) => `desk.lastBranch.${chat}`;
// Whether this browser folded the Pinned section; per browser, so not in the log.
const PINNED_FOLDED_KEY = "desk.pinnedFolded";

// An import can list thousands of rows, and every event in any chat changes
// the thread list. A row whose props are unchanged keeps its last render; its
// marks follow their own chat.
const Row = memo(ThreadRow);

// The chats in the list that need the owner, themselves or in one of their
// branches, for the "Needs you (N)" filter: the same need the row's gold mark
// draws (chatNeed). A workflow's agents have no row, as the list draws none for them.
function needingChats(store: Store, listed: ThreadSummary[]): ThreadSummary[] {
  const state = store.get();
  const isChatRow = (thread: ThreadSummary) => (thread.chat ?? thread.id) === thread.id && thread.childBy !== "workflow";
  const isOpen = (thread: ThreadSummary) => !thread.archived && thread.kind !== "imported";
  return listed.filter((thread) => isChatRow(thread) && isOpen(thread) && chatNeed(state, thread.id) !== null);
}

// A chat is one row; clicking it goes back to the branch you last viewed, if it still exists.
function lastBranchOf(store: Store, chat: string): string {
  if (typeof localStorage === "undefined") return chat;
  const last = localStorage.getItem(lastBranchKey(chat));
  return last !== null && store.get().threads.has(last) ? last : chat;
}

// A pick in the drawer shows its chat's row (panes/list-area.tsx) expanded and
// in view. The list does that for a chat that becomes the focused tab, but a
// pick can be the chat already focused, folded or scrolled away, and the list
// scrolls before the row has grown. So once the pick has rendered, the row is
// opened through its header, a disclosure button, and brought wholly into view
// once that has rendered too. With Layout: Panes there is no row to show.
function showRow(thread: string) {
  setTimeout(() => {
    const row = document.querySelector(`[data-row="${thread}"]`);
    if (!row) return;
    const header = row.querySelector<HTMLElement>("button[aria-expanded]");
    if (header?.getAttribute("aria-expanded") === "false") header.click();
    setTimeout(() => row.scrollIntoView({ block: "nearest" }));
  });
}

export function Sidebar({ store, active, defaultWorkspace, version, onThreadClick }: ThreadsPanelProps) {
  const threads = useThreads(store);
  // A phone has the drawer, so the hidden list, a wide screen's choice, waits for a wide one.
  const isNarrow = useNarrow();
  const isHidden = useSidebarHidden() && !isNarrow;
  const anyFinished = useAnyFinished(store);
  // Mod+B opens and closes it too (sidebar-hide.tsx).
  const drawerOpen = useDrawerOpen();
  const [query, setQuery] = useState("");
  // Chats whose chats are unfolded, and the New chat under this one asked for.
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set());
  const [under, setUnder] = useState<Under | undefined>();
  const [isNeedsOnly, setNeedsOnly] = useState(false);
  const isSearching = query.trim() !== "";
  // The latest of what a click uses, so the rows' callbacks never change.
  const clickWith = useRef({ onThreadClick, isNarrow });
  clickWith.current = { onThreadClick, isNarrow };
  const pick = useCallback((thread: string, e: MouseEvent) => {
    setDrawerOpen(false);
    setQuery("");
    clickWith.current.onThreadClick?.(thread, e);
    if (clickWith.current.isNarrow) showRow(thread);
  }, []);
  // Run by id, as a key press is, so this package needs nothing of the palette's
  // but its command's name; with the palette switched off there is no button.
  useRegistry();
  const openPalette = commandById("palette.open");
  const openCommands = () => {
    setDrawerOpen(false);
    void openPalette?.run({ store, thread: threadInUrl() }, "");
  };
  // Archiving a chat hides it with all its branches and the chats under it.
  // Imported records mix in, nested as their source had them (docs/spec/import.md, decision 9).
  const listed = useMemo(() => listedThreads(threads), [threads]);
  const pinned = useMemo(() => pinnedChats(listed), [listed]);
  const tree = useMemo(() => withoutPinned(buildTree(listed), pinned), [listed, pinned]);
  // The filter turns itself off once nothing needs the owner, so the list
  // comes back and a later need doesn't collapse it again without a click.
  const needing = needingChats(store, listed);
  const isNothingNeeding = needing.length === 0;
  useEffect(() => {
    if (isNothingNeeding) setNeedsOnly(false);
  }, [isNothingNeeding]);
  const showsNeedsOnly = isNeedsOnly && needing.length > 0 && !isSearching;
  const showsWholeList = !isSearching && !showsNeedsOnly;
  const [isPinnedFolded, setPinnedFolded] = useState(() => typeof localStorage !== "undefined" && localStorage.getItem(PINNED_FOLDED_KEY) === "1");
  const rememberPinnedFold = (isOpen: boolean) => {
    setPinnedFolded(!isOpen);
    if (typeof localStorage !== "undefined") localStorage.setItem(PINNED_FOLDED_KEY, isOpen ? "0" : "1");
  };
  const activeSummary = threads.find((thread) => thread.id === active);
  const activeChat = activeSummary?.chat ?? active;
  const activeChatSummary = listed.find((thread) => thread.id === activeChat);
  useEffect(() => {
    const isBranchOfChat = activeSummary !== undefined && activeSummary.kind !== "btw";
    if (isBranchOfChat && typeof localStorage !== "undefined") localStorage.setItem(lastBranchKey(activeChat!), activeSummary.id);
  }, [activeSummary?.id, activeSummary?.kind, activeChat]);
  // A chat opened from a link or a notice shows, so its parents unfold.
  useEffect(() => {
    const byId = new Map(listed.map((thread) => [thread.id, thread]));
    // A branch has no parent of its own: its chat does. A pinned chat sits in
    // Pinned, so the families above it do not hold it: they stay as they are,
    // and only the ones between the open chat and its nearest pinned chat unfold.
    const pinnedIds = new Set(pinned.map((thread) => thread.id));
    const chain = pinnedIds.has(activeChat!) ? [] : ancestorsOf(activeChatSummary, byId);
    const firstPinned = chain.findIndex((id) => pinnedIds.has(id));
    const holders = firstPinned === -1 ? chain : chain.slice(0, firstPinned + 1);
    const parents = holders.filter((id) => !unfolded.has(id));
    if (parents.length > 0) setUnfolded(new Set([...unfolded, ...parents]));
  }, [activeChat, activeChatSummary?.parent]);
  const toggleFamily = (chat: string) => {
    const next = new Set(unfolded);
    if (!next.delete(chat)) next.add(chat);
    setUnfolded(next);
  };
  const askNewUnder = useCallback((parent: ThreadSummary) => {
    setDrawerOpen(false);
    setUnder((now) => ({ ...underChoices(store, parent), request: (now?.request ?? 0) + 1 }));
  }, [store]);
  // The right-click menu's Under this chat asks for the same panel as the row's ⋯.
  // A hidden sidebar has no New thread to show it, so it is shown first.
  useMenuRequests("under", (chat) => {
    const parent = threads.find((thread) => thread.id === chat);
    if (!parent) return;
    if (isHidden) setSidebarHidden(false);
    askNewUnder(parent);
  });
  const pickChat = useCallback((chat: string, e: MouseEvent) => {
    const branch = lastBranchOf(store, chat);
    // The link would open the chat's first thread, whatever this click opens.
    if (branch !== chat) e.preventDefault();
    pick(branch, e);
  }, [store, pick]);
  const openIdOf = useCallback((chat: string) => lastBranchOf(store, chat), [store]);
  // From a page (#settings) a cleared hash brings the shell back,
  // and the pane shell reopens the layout it saved. On the chats view the
  // link does nothing, so it never drops the chat in focus.
  const goHome = (e: MouseEvent) => {
    e.preventDefault();
    setDrawerOpen(false);
    const isOnPage = location.hash !== "" && !location.hash.startsWith("#t-");
    if (isOnPage) location.hash = "";
  };
  // Dropping a pinned chat's row on another's puts it in that place.
  const allowPinnedDrop = (e: DragEvent) => {
    if (Array.from(e.dataTransfer.types).includes(THREAD_DRAG_TYPE)) e.preventDefault();
  };
  const dropOnPinned = (e: DragEvent) => {
    const dragged = e.dataTransfer.getData(THREAD_DRAG_TYPE);
    const chat = threads.find((thread) => thread.id === dragged)?.chat ?? dragged;
    const overId = (e.target as Element).closest?.("[data-thread]")?.getAttribute("data-thread");
    const to = pinned.findIndex((thread) => thread.id === overId);
    const isReorder = to !== -1 && chat !== overId && pinned.some((thread) => thread.id === chat);
    if (!isReorder) return;
    e.preventDefault();
    void postJson(`/api/threads/${chat}/pin`, { pinned: true, order: orderAt(pinned, chat, to) });
  };
  const row = (thread: ThreadSummary, level = 0, needsYou = false) => (
    <Row key={thread.id} store={store} thread={thread} active={thread.id === activeChat} level={level} needsYou={needsYou} onNewUnder={askNewUnder} onThreadClick={pickChat} openIdOf={openIdOf} />
  );
  // A package that fills thread.need (needs-you) draws a chat's own need as
  // its gold mark. With none on, the "!" says it, as it does for a chat
  // folded under this one.
  const isNeedDrawn = contributionsOf("thread.need").length > 0;
  // A chat, then the line that unfolds the chats under it, then those chats.
  function treeRows(thread: ThreadSummary, level: number, isPinnedRow = false): ReactNode[] {
    const events = store.get().events;
    // A "!" is for a chat that is in a family: a lone chat's ask has its own cards.
    // A pinned chat that sat under another is still in a family, though it left it.
    const isInFamily = level > 0 || tree.under.has(thread.id) || (isPinnedRow && thread.parent !== undefined);
    const asksItself = !isNeedDrawn && isInFamily && hasOpenAsk(events.get(thread.id));
    if (!tree.under.has(thread.id)) return [row(thread, level, asksItself)];
    const family = familyOf(tree, thread.id, events);
    const isOpen = unfolded.has(thread.id);
    const rows = [
      row(thread, level, asksItself || (!isOpen && family.needsYou)),
      <FamilyLine key={`${thread.id}:chats`} family={family} level={level + 1} isOpen={isOpen} onToggle={() => toggleFamily(thread.id)} />,
    ];
    if (!isOpen) return rows;
    return [...rows, ...tree.under.get(thread.id)!.flatMap((child) => treeRows(child, level + 1))];
  }

  // The rows carry their own marks; a list out of sight, hidden or in the
  // phone's closed drawer, says them on the button that brings it back.
  const isOutOfSight = isHidden || (isNarrow && !drawerOpen);
  const needsYou = isOutOfSight && threads.some((thread) => !thread.archived && thread.kind !== "imported" && hasOpenAsk(store.get().events.get(thread.id)));
  // Hidden, the list stays mounted so it keeps remembering the chat you are in.
  if (isHidden) return <CollapsedSidebar needsYou={needsYou} finished={anyFinished} />;
  const drawerReasons = isOutOfSight ? outOfSightReasons(needsYou, anyFinished) : [];
  const hasDrawerReason = drawerReasons.length > 0;
  return (
    <nav className={drawerOpen || isSearching ? "sidebar open" : "sidebar"} aria-label="Threads">
      {/* The hide button sits beside the link, not in it: a button inside a link is
          invalid, and its click would also take you home. */}
      <div className="brand">
        <a className="brand-home" href="#" aria-label="desk home" onClick={goHome}>
          <Logo />
          <span>desk</span>
        </a>
        <HideControl />
      </div>
      <NewThread defaultWorkspace={defaultWorkspace} under={under} />
      <SearchBox query={query} onQuery={setQuery} />
      <button className="drawer-toggle" aria-expanded={drawerOpen} aria-label={hasDrawerReason ? `Threads (${drawerReasons.join("; ")})` : undefined} onClick={() => setDrawerOpen(!drawerOpen)}>
        Threads
        {hasDrawerReason && <span className="needs-you-dot" aria-hidden="true" />}
      </button>
      {openPalette && (
        <button className="commands-button" aria-haspopup="dialog" onClick={openCommands}>
          Commands
        </button>
      )}
      <div className="drawer">
        {!isSearching && needing.length > 0 && (
          <button className="needs-filter" aria-pressed={showsNeedsOnly} onClick={() => setNeedsOnly(!showsNeedsOnly)}>
            Needs you ({needing.length})
          </button>
        )}
        {isSearching && <SearchResults query={query.trim()} store={store} onPick={pick} />}
        {showsNeedsOnly && <ul className="needs-only">{needing.map((thread) => row(thread))}</ul>}
        {showsWholeList && pinned.length > 0 && (
          <details className="pinned" open={!isPinnedFolded} onToggle={(e) => rememberPinnedFold(e.currentTarget.open)}>
            <summary>Pinned ({pinned.length})</summary>
            <ul onDragOver={allowPinnedDrop} onDrop={dropOnPinned}>{pinned.flatMap((thread) => treeRows(thread, 0, true))}</ul>
          </details>
        )}
        {showsWholeList && <ul>{tree.top.flatMap((thread) => treeRows(thread, 0))}</ul>}
        {showsWholeList && tree.archived.length > 0 && (
          <details className="archived">
            <summary>Archived ({tree.archived.length})</summary>
            <ul>{tree.archived.map((thread) => row(thread))}</ul>
          </details>
        )}
        <Slot name="threads.footer" props={{ store, onPick: () => setDrawerOpen(false) }} />
        <a className="settings-link" href="#settings" onClick={() => setDrawerOpen(false)}>Settings</a>
        {version && <footer className="version">desk {version}</footer>}
      </div>
    </nav>
  );
}
