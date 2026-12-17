// Beside a chat in the sidebar: "⑂ 3", which unfolds the chat's branches as
// indented rows, as deep as three levels with deeper ones flattened.
import { useState, useSyncExternalStore, type MouseEvent } from "react";
import { rowsOf, treeOf } from "../../../branches/tree.ts";
import type { ThreadSummary } from "../../../types.ts";
import { branchLabel } from "../../branch-labels.ts";
import { showTree } from "./bar.tsx";
import { needsYou } from "./tree.tsx";
import type { ThreadMarkProps } from "../../slots.tsx";
import { openThreadFrom, useStore, useThreads, type Store } from "../../store.ts";

const MAX_INDENT = 3;

// The chat's branches, as the sidebar shows them: archived ones aren't.
function branchesOf(threads: ThreadSummary[], chat: string) {
  const root = treeOf(threads, chat);
  return root ? rowsOf(root, new Set()).slice(1).filter((row) => !row.thread.archived) : [];
}

// What the row says about its branches. "needs you" wins over "replying".
type Summary = { count: number; busy: "needs" | "running" | null; ids: string[]; name: string };

function summarize(store: Store, chat: string): Summary {
  const rows = branchesOf([...store.get().threads.values()], chat);
  const needing = rows.filter((row) => needsYou(store, row.thread.id));
  const running = rows.filter((row) => row.thread.running);
  const [busy, ids] = needing.length > 0 ? (["needs", needing] as const) : running.length > 0 ? (["running", running] as const) : ([null, []] as const);
  return { count: rows.length, busy, ids: ids.map((row) => row.thread.id), name: ids[0] ? branchLabel(store, ids[0].thread.id) : "" };
}

function statusText({ busy, ids, name }: Summary): string {
  const who = ids.length === 1 ? name : `${ids.length} branches`;
  if (busy === "needs") return `! ${who} ${ids.length === 1 ? "needs" : "need"} you`;
  return `● ${who} replying`;
}

export function BranchMark({ thread }: ThreadMarkProps) {
  const store = useStore();
  const [open, setOpen] = useState(false);
  const subscribe = (fn: () => void) => {
    const unsubscribes = [store.subscribe(`thread:${thread}`, fn), store.subscribe(`chat:${thread}`, fn)];
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
  // A string, so another chat's events never re-render this row.
  const snapshot = () => JSON.stringify(summarize(store, thread));
  const summary: Summary = JSON.parse(useSyncExternalStore(subscribe, snapshot, snapshot));
  const isFirstThread = (store.get().threads.get(thread)?.chat ?? thread) === thread;
  if (summary.count === 0 || !isFirstThread) return null;

  // The status opens the branch it names, or the tree when it names several.
  function openStatus() {
    if (summary.ids.length === 1) return openThreadFrom({ from: "", thread: summary.ids[0]!, beside: false });
    openThreadFrom({ from: "", thread, beside: false });
    showTree(thread);
  }
  return (
    <>
      <button className="branch-mark" aria-expanded={open} title="Branches of this chat" onClick={() => setOpen(!open)}>
        {open ? "▾" : "▸"} ⑂ {summary.count}
      </button>
      {summary.busy && <button className="branch-status-link" onClick={openStatus}>{statusText(summary)}</button>}
      {open && <BranchList store={store} chat={thread} />}
    </>
  );
}

// Only an unfolded list follows every change to the thread list.
function BranchList({ store, chat }: { store: Store; chat: string }) {
  const threads = useThreads(store);
  const rows = branchesOf(threads, chat);
  // A side-by-side open leaves the link's own work (the URL) alone.
  const open = (id: string) => (e: MouseEvent) => {
    if (!e.metaKey && !e.ctrlKey) return;
    e.preventDefault();
    openThreadFrom({ from: chat, thread: id, beside: true });
  };
  return (
    <ul className="branch-list">
      {rows.map(({ thread, depth }) => (
        <li key={thread.id} style={{ paddingLeft: Math.min(depth, MAX_INDENT) * 12 }}>
          <a href={`#t-${thread.id}`} onClick={open(thread.id)}>{branchLabel(store, thread.id)}</a>
        </li>
      ))}
    </ul>
  );
}
