// The tree popover under the branch bar: the chat's branches, each with where
// it forked and what it is doing. Keys move through the rows and open one.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { rowsOf, type BranchNode, type TreeRow } from "../../../branches/tree.ts";
import { postJson } from "../../api.ts";
import { openThreadFrom, type Store } from "../../store.ts";
import { branchLabel, originOf } from "../../branch-labels.ts";

type Props = { store: Store; thread: string; root: BranchNode; onClose: () => void };

// "now", "5 min", "3 h" or "2 d": an event's time is a clock string that starts with its milliseconds.
function ago(at: string): string {
  const minutes = Math.floor((Date.now() - parseInt(at, 10)) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  return minutes < 24 * 60 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / (24 * 60))} d`;
}

// An ask the owner hasn't answered yet.
export function needsYou(store: Store, thread: string): boolean {
  const events = store.get().events.get(thread) ?? [];
  const answered = new Set(events.filter((event) => event.type === "perm.answered").map((event) => (event.data as { askId: string }).askId));
  return events.some((event) => event.type === "perm.asked" && !answered.has((event.data as { askId: string }).askId));
}

// What the filter reads: the row's title and where it forked.
function filterText(store: Store, row: TreeRow): string {
  const title = row.depth === 0 ? "main" : branchLabel(store, row.thread.id);
  return `${title} ${originOf(store, row.thread.id)}`.toLowerCase();
}

// Typing fills the filter, so every key stays on the list: Delete always means
// archive, never "delete a character". Archived branches show only for the filter "archived".
export function TreePopover({ store, thread, root, onClose }: Props) {
  const [cursor, setCursor] = useState(thread);
  const [filter, setFilter] = useState("");
  const [folded, setFolded] = useState(new Set<string>());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.focus();
  }, []);
  const sideQuestions = [...store.get().threads.values()].filter((each) => each.kind === "btw" && each.branchFrom === thread).length;
  const wantsArchived = filter === "archived";
  const matches = (row: TreeRow) => wantsArchived || filterText(store, row).includes(filter.toLowerCase());
  const rows = rowsOf(root, filter ? new Set() : folded).filter((row) => Boolean(row.thread.archived) === wantsArchived && matches(row));

  async function post(path: string, body: object) {
    setError(null);
    try {
      await postJson(path, body);
    } catch (err) {
      setError(String(err));
    }
  }

  function setFold(id: string, on: boolean) {
    const next = new Set(folded);
    if (on) next.add(id);
    else next.delete(id);
    setFolded(next);
  }

  // Whether the key was one of the list's.
  function answerArchive(key: string): boolean {
    if (key === "Enter") void post(`/api/threads/${archiving}/archive`, { archived: true });
    const isAnswer = key === "Enter" || key === "Escape";
    if (isAnswer) setArchiving(null);
    return isAnswer;
  }

  function move(e: KeyboardEvent): boolean {
    const at = Math.max(0, rows.findIndex((row) => row.thread.id === cursor));
    const current = rows[at]!;
    if (e.key === "ArrowDown") setCursor(rows[Math.min(at + 1, rows.length - 1)]!.thread.id);
    else if (e.key === "ArrowUp") setCursor(rows[Math.max(at - 1, 0)]!.thread.id);
    else if (e.key === "ArrowLeft") {
      // Fold the row, or go to its parent.
      if (current.hasChildren && !folded.has(cursor)) setFold(cursor, true);
      else if (current.thread.branchFrom) setCursor(current.thread.branchFrom);
    } else if (e.key === "ArrowRight") {
      // Unfold the row, or go to its first child.
      if (folded.has(cursor)) setFold(cursor, false);
      else if (current.hasChildren) setCursor(rows[at + 1]!.thread.id);
    } else if (e.key === "Enter") {
      openThreadFrom({ from: thread, thread: cursor, beside: e.metaKey || e.ctrlKey });
      onClose();
    } else if (e.key === "F2") setRenaming(cursor);
    // The chat itself is archived from the sidebar.
    else if (e.key === "Delete") setArchiving(current.depth > 0 ? cursor : null);
    else if (e.key === "Backspace") setFilter(filter.slice(0, -1));
    else if (e.key === "Escape" && filter) setFilter("");
    else if (e.key === "Escape") onClose();
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) setFilter(filter + e.key);
    else return false;
    return true;
  }

  function onKeyDown(e: KeyboardEvent) {
    // A rename field's own keys are its own.
    if (e.target !== e.currentTarget || rows.length === 0) return;
    const isHandled = archiving ? answerArchive(e.key) : move(e);
    // Esc here closes the popover; it must not also stop the reply (ES's Esc skips a handled key).
    if (isHandled) e.preventDefault();
  }

  function rename(id: string, title: string) {
    setRenaming(null);
    if (title) void post(`/api/threads/${id}/rename`, { title });
    list.current?.focus();
  }

  return (
    <div className="branch-tree" role="tree" tabIndex={0} ref={list} onKeyDown={onKeyDown}>
      {filter && <div className="branch-filter">Filter: {filter}</div>}
      {rows.map((row) => {
        const id = row.thread.id;
        const state = { isCurrent: id === thread, isCursor: id === cursor, isFolded: folded.has(id), renaming: renaming === id };
        return <BranchRow key={id} store={store} row={row} {...state} onCursor={() => setCursor(id)} onRename={(title) => rename(id, title)} />;
      })}
      {archiving && <div className="branch-confirm">Archive "{branchLabel(store, archiving)}"? Enter / Esc</div>}
      {error && <div className="error">{error}</div>}
      {sideQuestions > 0 && <div className="branch-side">Side questions ({sideQuestions})</div>}
      <div className="branch-hint">Enter open · Mod+Enter beside · F2 rename · Del archive · Esc close</div>
    </div>
  );
}

type RowProps = { store: Store; row: TreeRow; isCurrent: boolean; isCursor: boolean; isFolded: boolean; renaming: boolean; onCursor: () => void; onRename: (title: string) => void };

function BranchRow({ store, row, isCurrent, isCursor, isFolded, renaming, onCursor, onRename }: RowProps) {
  const { thread, depth } = row;
  const status = thread.running ? "● replying" : needsYou(store, thread.id) ? "! needs you" : ago(thread.updatedAt);
  const title = depth === 0 ? "main" : branchLabel(store, thread.id);
  const foldMark = row.hasChildren ? (isFolded ? "▸ " : "▾ ") : "";
  // In the rename field Enter saves and Esc cancels; the key stays the field's.
  function renameKeys(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    onRename(e.key === "Enter" ? e.currentTarget.value.trim() : "");
  }
  return (
    <div role="treeitem" aria-selected={isCursor} aria-level={depth + 1} className={isCurrent ? "current" : undefined} style={{ paddingLeft: 8 + depth * 16 }} onClick={onCursor}>
      {renaming ? (
        <input aria-label="Branch name" defaultValue={title} autoFocus maxLength={200} onBlur={() => onRename("")} onKeyDown={renameKeys} />
      ) : (
        <span className="branch-title">{foldMark}{title}</span>
      )}
      <span className="branch-origin">{originOf(store, thread.id)}</span>
      <span className="branch-status">{status}</span>
    </div>
  );
}
