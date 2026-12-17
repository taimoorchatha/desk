// Above a chat with more than one branch: where you are among them, and a
// button for the tree popover. Alt+B opens the popover from anywhere in the
// pane, even when the chat has one branch and no bar.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { rowsOf, treeOf } from "../../../branches/tree.ts";
import type { ChatHeaderProps, Command } from "../../slots.tsx";
import { useStore, useThreads, type Store } from "../../store.ts";
import { branchLabel } from "../../branch-labels.ts";
import { TreePopover } from "./tree.tsx";

const TOGGLE_TREE = "desk:branch-tree";
const OPEN_TREE = "desk:branch-tree-open";
// A tree asked for before the chat's pane is on screen opens when its bar appears.
let pendingTree: string | null = null;

// Opens the tree of the chat in the pane showing `thread`, now or once it does.
export function showTree(thread: string): void {
  pendingTree = thread;
  window.dispatchEvent(new CustomEvent(OPEN_TREE, { detail: thread }));
}

// The key's command names the thread of the pane in focus; that pane's bar answers.
export const treeCommand: Command = {
  id: "branches.tree",
  title: "Show this chat's branches",
  run: async ({ thread }) => void window.dispatchEvent(new CustomEvent(TOGGLE_TREE, { detail: thread })),
};

type Where = { position: number; count: number; label: string };

function whereIn(store: Store, thread: string): Where {
  const chat = store.get().threads.get(thread)?.chat ?? thread;
  const root = treeOf([...store.get().threads.values()], chat);
  const rows = root ? rowsOf(root, new Set()).filter((row) => !row.thread.archived) : [];
  const position = rows.findIndex((row) => row.thread.id === thread) + 1;
  return { position, count: rows.length, label: thread === chat ? "main" : branchLabel(store, thread) };
}

// Listens to its own chat only, so a reply streaming in another chat doesn't render this pane.
export function BranchBar({ thread }: ChatHeaderProps) {
  const store = useStore();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const isMine = (e: Event) => (e as CustomEvent<string>).detail === thread;
    const toggle = (e: Event) => isMine(e) && setOpen((was) => !was);
    const show = (e: Event) => {
      if (!isMine(e)) return;
      pendingTree = null;
      setOpen(true);
    };
    window.addEventListener(TOGGLE_TREE, toggle);
    window.addEventListener(OPEN_TREE, show);
    if (pendingTree === thread) show(new CustomEvent(OPEN_TREE, { detail: thread }));
    return () => {
      window.removeEventListener(TOGGLE_TREE, toggle);
      window.removeEventListener(OPEN_TREE, show);
    };
  }, [thread]);

  const chat = store.get().threads.get(thread)?.chat ?? thread;
  const subscribe = (fn: () => void) => {
    const unsubscribes = [store.subscribe(`thread:${thread}`, fn), store.subscribe(`chat:${chat}`, fn)];
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
  // A fresh object each time would never compare equal, so the last one is kept while nothing differs.
  const last = useRef<Where | null>(null);
  const snapshot = () => {
    const next = whereIn(store, thread);
    const prev = last.current;
    const isSame = prev?.position === next.position && prev.count === next.count && prev.label === next.label;
    last.current = isSame ? prev : next;
    return last.current;
  };
  const { position, count, label } = useSyncExternalStore(subscribe, snapshot, snapshot);
  return (
    <div className="branch-bar">
      {count > 1 && (
        <button aria-expanded={open} onClick={() => setOpen(!open)}>
          ⑂ {label} ▾
        </button>
      )}
      {count > 1 && <span className="branch-count">{position} of {count} branches</span>}
      {open && <OpenTree store={store} thread={thread} chat={chat} onClose={() => setOpen(false)} />}
    </div>
  );
}

// Only an open popover follows every change to the thread list.
function OpenTree({ store, thread, chat, onClose }: { store: Store; thread: string; chat: string; onClose: () => void }) {
  const root = treeOf(useThreads(store), chat);
  return root && <TreePopover store={store} thread={thread} root={root} onClose={onClose} />;
}
