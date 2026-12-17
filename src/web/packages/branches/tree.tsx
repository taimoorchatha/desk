// The tree popover under the branch bar: the chat's branches, each with where
// it forked and what it is doing. Keys move through the rows and open one.
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { rowsOf, type BranchNode, type TreeRow } from "../../../branches/tree.ts";
import { branchOf } from "../../../branches/view.ts";
import { postJson } from "../../api.ts";
import { commandById } from "../../keys.ts";
import type { ThreadSummary } from "../../../types.ts";
import { DEFAULT_TITLE, openThreadFrom, threadLabel, type Store } from "../../store.ts";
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
  const idPrefix = useId();
  useEffect(() => {
    list.current?.focus();
  }, []);
  const isOpenTopic = (each: ThreadSummary) => {
    const isSubtask = branchOf(store.get().events.get(each.id) ?? [])?.how === "subtask";
    return each.branchFrom === thread && !each.archived && (each.kind === "btw" || isSubtask);
  };
  const sideQuestions = [...store.get().threads.values()].filter(isOpenTopic).length;
  const wantsArchived = filter === "archived";
  const matches = (row: TreeRow) => wantsArchived || filterText(store, row).includes(filter.toLowerCase());
  const rows = rowsOf(root, filter ? new Set() : folded).filter((row) => Boolean(row.thread.archived) === wantsArchived && matches(row));

  // The keys act on the row the owner sees: a filter that hides the cursor moves it to the first match.
  const isCursorShown = rows.some((row) => row.thread.id === cursor);
  if (!isCursorShown && rows[0]) setCursor(rows[0].thread.id);
  const at = Math.max(0, rows.findIndex((row) => row.thread.id === cursor));
  const current = rows[at];
  const currentId = current?.thread.id ?? cursor;

  async function post(path: string, body: object) {
    setError(null);
    try {
      await postJson(path, body);
    } catch (err) {
      setError(String(err));
    }
  }

  // The panel is the tangents package's: its own command opens it, so with that package off the link does nothing.
  function openTangents() {
    onClose();
    void commandById("tangents.open")?.run({ store, thread }, "");
  }

  // Esc hands the caret back to the pane's message box, not to the page.
  function closeToComposer() {
    const pane = list.current?.closest("[data-pane]");
    onClose();
    pane?.querySelector("textarea")?.focus();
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
    if (e.key === "Backspace") setFilter(filter.slice(0, -1));
    else if (e.key === "Escape" && filter) setFilter("");
    else if (e.key === "Escape") closeToComposer();
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) setFilter(filter + e.key);
    else if (!current) return false;
    else if (e.key === "ArrowDown") setCursor(rows[Math.min(at + 1, rows.length - 1)]!.thread.id);
    else if (e.key === "ArrowUp") setCursor(rows[Math.max(at - 1, 0)]!.thread.id);
    else if (e.key === "ArrowLeft") {
      // Fold the row, or go to its parent when the filter leaves it showing.
      const parent = rows.find((row) => row.thread.id === current.thread.branchFrom);
      if (current.hasChildren && !folded.has(currentId)) setFold(currentId, true);
      else if (parent) setCursor(parent.thread.id);
    } else if (e.key === "ArrowRight") {
      // Unfold the row, or go to its first child.
      const child = rows[at + 1];
      if (folded.has(currentId)) setFold(currentId, false);
      else if (child && child.thread.branchFrom === currentId) setCursor(child.thread.id);
    } else if (e.key === "Enter") {
      openThreadFrom({ from: thread, thread: currentId, beside: e.metaKey || e.ctrlKey });
      onClose();
    } else if (e.key === "F2") setRenaming(currentId);
    // The chat itself is archived from the sidebar.
    else if (e.key === "Delete") setArchiving(current.depth > 0 ? currentId : null);
    else return false;
    return true;
  }

  function onKeyDown(e: KeyboardEvent) {
    // A rename field's own keys are its own.
    if (e.target !== e.currentTarget) return;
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
    <div className="branch-tree">
      <div role="tree" aria-label={`Branches of ${threadLabel(store.get(), root.thread.id)}`} aria-activedescendant={current && `${idPrefix}${current.thread.id}`} tabIndex={0} ref={list} onKeyDown={onKeyDown}>
        {rows.map((row) => {
          const id = row.thread.id;
          const state = { isCurrent: id === thread, isCursor: id === currentId, isFolded: folded.has(id), renaming: renaming === id };
          return <BranchRow key={id} domId={`${idPrefix}${id}`} store={store} row={row} {...state} onCursor={() => setCursor(id)} onRename={(title) => rename(id, title)} />;
        })}
      </div>
      {filter && <div className="branch-filter">Filter: {filter}</div>}
      {archiving && <div className="branch-confirm">Archive "{branchLabel(store, archiving)}"? Enter / Esc</div>}
      {error && <div className="error">{error}</div>}
      {sideQuestions > 0 && <button className="branch-side" onClick={openTangents}>Side questions ({sideQuestions}) ›</button>}
      <div className="branch-hint">Enter open · Mod+Enter beside · F2 rename · Del archive · Esc close</div>
    </div>
  );
}

type RowProps = { domId: string; store: Store; row: TreeRow; isCurrent: boolean; isCursor: boolean; isFolded: boolean; renaming: boolean; onCursor: () => void; onRename: (title: string) => void };

function BranchRow({ domId, store, row, isCurrent, isCursor, isFolded, renaming, onCursor, onRename }: RowProps) {
  const { thread, depth } = row;
  const element = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (isCursor) element.current?.scrollIntoView({ block: "nearest" });
  }, [isCursor]);
  const isSubtask = branchOf(store.get().events.get(thread.id) ?? [])?.how === "subtask";
  const working = isSubtask ? "◌ subtask working" : "● replying";
  const status = thread.running ? working : needsYou(store, thread.id) ? "! needs you" : ago(thread.updatedAt);
  const title = depth === 0 ? "main" : branchLabel(store, thread.id);
  // The field starts with the stored title, never the live label: saving a label that quotes a
  // message would keep the quote after the message is redacted.
  const storedTitle = thread.title === DEFAULT_TITLE ? "" : thread.title;
  const placeholder = depth === 0 ? threadLabel(store.get(), thread.id) : title;
  const foldMark = row.hasChildren ? (isFolded ? "▸ " : "▾ ") : "";
  // In the rename field Enter saves and Esc cancels; the key stays the field's.
  function renameKeys(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    const typed = e.currentTarget.value.trim();
    onRename(e.key === "Enter" && typed !== storedTitle ? typed : "");
  }
  return (
    <div id={domId} ref={element} role="treeitem" aria-selected={isCursor} aria-expanded={row.hasChildren ? !isFolded : undefined} aria-level={depth + 1} className={isCurrent ? "current" : undefined} style={{ paddingLeft: 8 + depth * 16 }} onClick={onCursor}>
      {renaming ? (
        <input aria-label="Branch name" defaultValue={storedTitle} placeholder={placeholder} autoFocus maxLength={200} onBlur={() => onRename("")} onKeyDown={renameKeys} />
      ) : (
        <span className="branch-title">{foldMark}{title}</span>
      )}
      <span className="branch-origin">{originOf(store, thread.id)}</span>
      <span className="branch-status">{status}</span>
    </div>
  );
}
