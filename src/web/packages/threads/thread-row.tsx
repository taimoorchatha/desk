// One row of the thread list: the label and folder, the running dot, other
// packages' marks, and a menu to rename, pin, move, archive, restore or redact the title (also asked for by
// the right-click menu, threads/menu.ts). A
// double-click on the label renames it in place: Enter saves, Esc cancels.
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { REDACTED } from "../../../store/redact.ts";
import type { StoredEvent, ThreadSummary } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { THREAD_DRAG_TYPE } from "../../drag.ts";
import { Slot } from "../../slots.tsx";
import { useThreadLabel, type Store } from "../../store.ts";
import { indentOf, NeedsYouMark } from "../children/line.tsx";
import { useMenuRequests } from "./menu.ts";
import { orderAfterMove } from "./pinned.ts";

// level: how many chats it sits under. needsYou: it, or a chat folded under it,
// asks the owner. onNewUnder: the menu's New chat under this one.
type RowProps = {
  store: Store;
  thread: ThreadSummary;
  active: boolean;
  level?: number;
  needsYou?: boolean;
  onNewUnder?: (thread: ThreadSummary) => void;
  onThreadClick?: (thread: string, e: MouseEvent) => void;
  // The thread a click on this row opens, which a drag carries too.
  openIdOf?: (chat: string) => string;
};

export function ThreadRow({ store, thread, active, level = 0, needsYou = false, onNewUnder, onThreadClick, openIdOf }: RowProps) {
  const label = useThreadLabel(store, thread.id);
  const [draft, setDraft] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmingRedact, setConfirmingRedact] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rowRef = useRef<HTMLLIElement>(null);

  // The right-click menu's Redact title… opens this row's confirm, as its ⋯ does.
  useMenuRequests("redact-title", (chat) => {
    if (chat !== thread.id) return;
    setError(null);
    setConfirmingRedact(true);
    setMenuOpen(true);
  });

  // A click outside closes the menu.
  useEffect(() => {
    if (!menuOpen) return;
    const closeOutside = (e: PointerEvent) => {
      if (!rowRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [menuOpen]);

  function startRename() {
    setMenuOpen(false);
    setError(null);
    setDraft(label ?? "");
  }

  function cancelRename() {
    setError(null);
    setDraft(null);
  }

  // The new title shows when its event comes back over the live socket.
  async function saveRename(title: string) {
    const isUnchanged = title === "" || title === label;
    if (isUnchanged) return setDraft(null);
    try {
      await postJson(`/api/threads/${thread.id}/rename`, { title });
      setDraft(null);
    } catch (err) {
      setError(String(err));
    }
  }

  // The row moves between the list and Archived when the event comes back.
  async function setArchived(archived: boolean) {
    setMenuOpen(false);
    try {
      await postJson(`/api/threads/${thread.id}/archive`, { archived });
    } catch (err) {
      setError(String(err));
    }
  }

  // The row moves into or out of Pinned, or within it, when the event comes back.
  async function pin(body: { pinned: boolean; order?: number }) {
    setMenuOpen(false);
    try {
      await postJson(`/api/threads/${thread.id}/pin`, body);
    } catch (err) {
      setError(String(err));
    }
  }

  // The server blanks this rename and every title before it, and the row
  // relabels when its event.redacted comes back.
  async function redactTitle(rename: StoredEvent) {
    setMenuOpen(false);
    try {
      await postJson(`/api/threads/${thread.id}/redact`, { eventId: rename.id, reason: "" });
    } catch (err) {
      setError(String(err));
    }
  }

  // From the right-click menu, this button appears under the pointer, so the
  // second click of a double-click on "Redact title…" would land on it.
  function redactOnSingleClick(e: MouseEvent) {
    const isSecondClickOfDouble = e.detail > 1;
    if (isSecondClickOfDouble) return;
    void redactTitle(newestRename!);
  }

  function startChildHere() {
    setMenuOpen(false);
    onNewUnder?.(thread);
  }

  function toggleMenu() {
    setError(null);
    setConfirmingRedact(false);
    setMenuOpen(!menuOpen);
  }

  // Esc is taken here, so it never also stops a reply.
  function renameKeys(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      return cancelRename();
    }
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void saveRename(draft!.trim());
  }

  // A link is already draggable, so the row only says what a drag carries.
  const name =
    draft === null ? (
      <a href={`#t-${thread.id}`} onClick={(e) => onThreadClick?.(thread.id, e)} onDoubleClick={startRename} onDragStart={(e) => e.dataTransfer.setData(THREAD_DRAG_TYPE, openIdOf?.(thread.id) ?? thread.id)}>
        {label}
        {thread.workspace && <span className="thread-folder" title={thread.workspace}>{folderName(thread.workspace)}</span>}
      </a>
    ) : (
      // Leaving the field without Enter keeps the old name.
      <input className="rename" aria-label="Thread name" value={draft} maxLength={200} autoFocus
        onChange={(e) => setDraft(e.target.value)} onKeyDown={renameKeys} onBlur={cancelRename} />
    );
  // Read when the menu opens, which re-renders the row. A title that never
  // came from a rename, or one already blanked, has nothing to redact.
  const newestRename = store.get().events.get(thread.id)?.findLast((event) => event.type === "thread.renamed");
  const canRedactTitle = newestRename !== undefined && label !== REDACTED;
  const isPinned = thread.pinOrder !== undefined;
  const canPin = !thread.archived;
  // Each scans every thread, and the row re-renders on every event of its chat,
  // so they are worked out when the menu opens, which re-renders the row.
  const showsMoves = isPinned && menuOpen;
  const moveUpTo = showsMoves ? orderAfterMove(store.get().threads.values(), thread.id, -1) : undefined;
  const moveDownTo = showsMoves ? orderAfterMove(store.get().threads.values(), thread.id, 1) : undefined;
  const canStartChild = onNewUnder !== undefined && !thread.archived && thread.kind !== "imported";
  // Redacting can't be undone, so the menu asks first.
  const menu = confirmingRedact ? (
    <div className="row-menu" role="menu">
      <span>Blank this title and the ones before it, for good?</span>
      <button role="menuitem" onClick={redactOnSingleClick}>Redact for good</button>
      <button role="menuitem" onClick={() => setConfirmingRedact(false)}>Cancel</button>
    </div>
  ) : (
    <div className="row-menu" role="menu">
      <button role="menuitem" onClick={startRename}>Rename</button>
      {canStartChild && <button role="menuitem" onClick={startChildHere}>New chat under this one</button>}
      {canPin && <button role="menuitem" onClick={() => pin({ pinned: !isPinned })}>{isPinned ? "Unpin" : "Pin"}</button>}
      {moveUpTo !== undefined && <button role="menuitem" onClick={() => pin({ pinned: true, order: moveUpTo })}>Move up in Pinned</button>}
      {moveDownTo !== undefined && <button role="menuitem" onClick={() => pin({ pinned: true, order: moveDownTo })}>Move down in Pinned</button>}
      <button role="menuitem" onClick={() => setArchived(!thread.archived)}>{thread.archived ? "Restore" : "Archive"}</button>
      {canRedactTitle && <button role="menuitem" onClick={() => setConfirmingRedact(true)}>Redact title</button>}
    </div>
  );
  return (
    <li ref={rowRef} data-menu="chat" data-thread={thread.id} className={active ? "active" : undefined} style={level > 0 ? { paddingLeft: indentOf(level) } : undefined}>
      {level > 0 && <span className="child-arrow" aria-hidden="true">↳</span>}
      {name}
      {needsYou && <NeedsYouMark />}
      {thread.running && (
        <span className="running" title="Replying">
          <span className="visually-hidden">replying</span>
        </span>
      )}
      <Slot name="thread.mark" props={{ thread: thread.id }} />
      <button className="row-menu-toggle" aria-label="Thread actions" aria-expanded={menuOpen} onClick={toggleMenu}>
        ⋯
      </button>
      {menuOpen && menu}
      {error && <span className="error" role="alert">{error}</span>}
    </li>
  );
}

function folderName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}
