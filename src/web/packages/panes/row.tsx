// One row of the list layout: a one-line header that is a disclosure button,
// and, when expanded, the same panel a pane shows. A folded row mounts no chat
// and no terminal; it says only its title, its state and, when that helps, a
// snippet: the ask that needs you, or the first line of a reply you haven't seen.
import { useEffect, useRef, useSyncExternalStore, type FocusEvent, type Ref } from "react";
import { postJson } from "../../api.ts";
import { useTabLabel } from "../../branch-labels.ts";
import { replyText } from "../../../llm/content.ts";
import { Slot } from "../../slots.tsx";
import { useRunning, useSynced, type ClientState, type Store } from "../../store.ts";
import type { EventData, StoredEvent, ThreadSummary } from "../../../types.ts";
import { buildTree, type Tree } from "../children/tree.ts";
import { terminalName } from "./layout.ts";
import type { Row } from "./list.ts";
import { EndPrompt } from "./tabs.tsx";

// ask: the unanswered ask's words; ended: the last execution.ended's id; reply: the last reply's first line.
export type RowSummary = { ask: string | null; failed: boolean; ended: string | null; reply: string };
type RowState = "needs" | "replying" | "new" | "quiet";

const NO_EVENTS: StoredEvent[] = [];
const SNIPPET_LENGTH = 80;

// Kept by the events array and its length, so a summary is worked out again
// only when the thread gains an event. Live text streams outside the log, so
// a streaming reply costs a folded row nothing.
const summaries = new WeakMap<StoredEvent[], { length: number; summary: RowSummary }>();

export function rowSummary(events: StoredEvent[]): RowSummary {
  const cached = summaries.get(events);
  if (cached?.length === events.length) return cached.summary;
  const answered = new Set(events.filter((event) => event.type === "perm.answered").map((event) => (event.data as EventData["perm.answered"]).askId));
  const isOpenAsk = (event: StoredEvent) => event.type === "perm.asked" && !answered.has((event.data as EventData["perm.asked"]).askId);
  const ask = events.findLast(isOpenAsk)?.data as EventData["perm.asked"] | undefined;
  const lastEnd = events.findLast((event) => event.type === "execution.ended");
  const textOf = (event: StoredEvent) => (event.type === "msg.assistant" ? replyText((event.data as EventData["msg.assistant"]).content).trim() : "");
  const lastReply = events.findLast((event) => textOf(event) !== "");
  const firstLine = lastReply ? textOf(lastReply).split("\n")[0]! : "";
  const summary: RowSummary = {
    ask: ask ? `Allow ${ask.tool}?` : null,
    failed: (lastEnd?.data as EventData["execution.ended"] | undefined)?.outcome === "failed",
    ended: lastEnd?.id ?? null,
    reply: firstLine.slice(0, SNIPPET_LENGTH),
  };
  summaries.set(events, { length: events.length, summary });
  return summary;
}

function needsYou(summary: RowSummary): boolean {
  return summary.ask !== null || summary.failed;
}

// One tree for every row. Before the first sync the store fills the same
// map in place, so its size tells a map that gained a chat.
let builtTree: { threads: Map<string, ThreadSummary>; size: number; tree: Tree } | null = null;
function treeOf(threads: Map<string, ThreadSummary>): Tree {
  const isSame = builtTree?.threads === threads && builtTree.size === threads.size;
  if (!isSame) builtTree = { threads, size: threads.size, tree: buildTree([...threads.values()]) };
  return builtTree!.tree;
}

// An open ask of a chat started under this row's chat, however deep, or of
// one of their branches, as the sidebar's familyOf looks for them. The row's
// chat draws that ask's card, so folding the row must not hide it.
export function familyAsk(state: ClientState, thread: string): string | null {
  const tree = treeOf(state.threads);
  const chat = state.threads.get(thread)?.chat ?? thread;
  const pending = [...(tree.under.get(chat) ?? [])];
  for (let child = pending.pop(); child; child = pending.pop()) {
    for (const each of [child, ...(tree.branches.get(child.id) ?? [])]) {
      const ask = rowSummary(state.events.get(each.id) ?? NO_EVENTS).ask;
      if (ask) return `${child.title} asks: ${ask}`;
    }
    pending.push(...(tree.under.get(child.id) ?? []));
  }
  return null;
}

export function rowNeedsYou(state: ClientState, thread: string): boolean {
  return needsYou(rowSummary(state.events.get(thread) ?? NO_EVENTS)) || familyAsk(state, thread) !== null;
}

// Needs you wins over replying, and replying over a new reply. seen is
// undefined until the row has recorded what it first showed, so opening the
// list doesn't mark every old reply new.
function rowState(summary: RowSummary, family: string | null, running: boolean, seen: string | undefined): RowState {
  if (needsYou(summary) || family !== null) return "needs";
  if (running) return "replying";
  const hasUnseen = summary.ended !== null && seen !== undefined && seen !== summary.ended;
  return hasUnseen ? "new" : "quiet";
}

function useRowSummary(store: Store, thread: string): RowSummary {
  const snapshot = () => rowSummary(store.get().events.get(thread) ?? NO_EVENTS);
  return useSyncExternalStore((fn) => store.subscribe(`thread:${thread}`, fn), snapshot, snapshot);
}

// Every event changes the threads map, so this reads on each one; the string
// snapshot means other chats' events re-render nothing.
function useFamilyAsk(store: Store, thread: string): string | null {
  const snapshot = () => (thread === "" ? null : familyAsk(store.get(), thread));
  return useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
}

const GLYPHS: Record<RowState, string> = { needs: "!", replying: "◐", new: "●", quiet: "" };
const WORDS: Record<RowState, string> = { needs: "needs you", replying: "replying", new: "new reply", quiet: "" };

type Props = {
  store: Store;
  row: Row;
  expanded: boolean;
  maximized: boolean;
  // How many other rows need the owner, said in the maximized header.
  othersNeeding: number;
  seen: string | undefined;
  isAsking: boolean;
  onToggle: () => void;
  onMaximize: () => void;
  onRestore: () => void;
  onShowOthers: () => void;
  onClose: () => void;
  onEnd: () => void;
  onKeep: () => void;
  onSeen: (ended: string) => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  nodeRef: Ref<HTMLElement>;
};

export function ListRow(props: Props) {
  const { store, row, expanded, maximized, othersNeeding, seen, isAsking, onToggle, onMaximize, onRestore, onShowOthers, onClose, onEnd, onKeep, onSeen, onFocus, nodeRef } = props;
  const { key, item } = row;
  // A hook can't be skipped, so a terminal asks about no thread and ignores the answer.
  const thread = item.kind === "chat" ? item.thread : "";
  const chatLabel = useTabLabel(store, thread);
  const summary = useRowSummary(store, thread);
  const family = useFamilyAsk(store, thread);
  const running = useRunning(store, thread);
  const synced = useSynced(store);
  const name = item.kind === "terminal" ? terminalName(item.folder) : "";
  const title = item.kind === "chat" ? (chatLabel?.full ?? "chat") : `terminal ${name}`;
  const state = rowState(summary, family, running, seen);
  const snippet = state === "needs" ? (summary.ask ?? family ?? "The reply failed") : state === "new" ? summary.reply : "";

  // What an expanded row shows counts as seen, and so does what a row showed when it first appeared.
  useEffect(() => {
    const isChat = item.kind === "chat";
    const isUnrecorded = seen === undefined;
    const isShowingNewer = expanded && seen !== (summary.ended ?? "");
    if (synced && isChat && (isUnrecorded || isShowingNewer)) onSeen(summary.ended ?? "");
  }, [synced, expanded, seen, summary.ended]);

  // Maximizing puts the caret in the composer; going back puts it on the header the owner left from.
  const toggle = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const wasMaximized = useRef(maximized);
  useEffect(() => {
    if (wasMaximized.current === maximized) return;
    wasMaximized.current = maximized;
    if (maximized) box.current?.querySelector("textarea")?.focus();
    else toggle.current?.focus();
  }, [maximized]);

  const headId = `row-head-${key}`;
  const boxId = `row-box-${key}`;
  const words = (
    <>
      <span className="row-glyph" aria-hidden="true">
        {GLYPHS[state]}
      </span>
      <span className="row-title">
        {item.kind === "chat" ? (chatLabel?.shown ?? "Loading…") : <Slot name="tab.label" keyedBy="terminal" props={{ id: item.id, folder: item.folder, name }} fallback={TerminalFolderName} />}
      </span>
      {WORDS[state] && <span className="row-words">, {WORDS[state]}</span>}
      {snippet && <span className="row-snippet">{snippet}</span>}
    </>
  );
  const others = othersNeeding === 1 ? "! 1 other needs you" : `! ${othersNeeding} others need you`;
  const rowClass = `list-row ${state}${expanded ? " expanded" : ""}${maximized ? " maximized" : ""}`;
  return (
    <section ref={nodeRef} className={rowClass} data-row={key}>
      <div className="row-head" data-menu="tab" data-tab={key} data-leaf={row.leaf}>
        {maximized && (
          <button className="row-back" aria-label="Back to the list" onClick={onRestore}>
            ‹ All
          </button>
        )}
        {/* Maximized, the header is a heading: the row no longer folds. */}
        {maximized ? (
          <h2 id={headId} className="row-heading">
            {words}
          </h2>
        ) : (
          <button ref={toggle} id={headId} className="row-toggle" aria-expanded={expanded} aria-controls={boxId} onClick={onToggle}>
            {words}
          </button>
        )}
        {maximized && running && (
          <button className="row-stop" onClick={() => stop(thread)}>
            Stop
          </button>
        )}
        {maximized && othersNeeding > 0 && (
          <button className="row-others" onClick={onShowOthers}>
            {others}
          </button>
        )}
        {expanded && !maximized && (
          <button className="row-maximize" aria-label={`Maximize ${title}`} title="Fill the screen with this row" onClick={onMaximize}>
            ⤢
          </button>
        )}
        {isAsking ? (
          <EndPrompt name={name} onEnd={onEnd} onKeep={onKeep} />
        ) : (
          <RowMenu title={title} expanded={expanded} maximized={maximized} onToggle={onToggle} onMaximize={maximized ? onRestore : onMaximize} onClose={onClose} />
        )}
      </div>
      {expanded && (
        <div ref={box} id={boxId} className="row-box" role="region" aria-labelledby={headId} onFocus={onFocus}>
          <Slot
            name="panel"
            keyedBy={item.kind}
            props={item.kind === "chat" ? { store, thread: item.thread, autoFocus: false } : { id: item.id, folder: item.folder, autoFocus: false }}
            fallback={item.kind === "terminal" ? TerminalOff : undefined}
          />
        </div>
      )}
    </section>
  );
}

// The composer below keeps its own Stop, which says why a stop failed, so this one stays quiet.
function stop(thread: string) {
  postJson(`/api/threads/${thread}/stop`, {}).catch(() => {});
}

type MenuProps = { title: string; expanded: boolean; maximized: boolean; onToggle: () => void; onMaximize: () => void; onClose: () => void };

// The touch route to a row's actions, beside the long-press the tab mark gives.
function RowMenu({ title, expanded, maximized, onToggle, onMaximize, onClose }: MenuProps) {
  const details = useRef<HTMLDetailsElement>(null);
  const pick = (action: () => void) => () => {
    details.current!.open = false;
    action();
  };
  return (
    <details ref={details} className="row-menu">
      <summary aria-label={`Menu for ${title}`}>⋯</summary>
      <div className="menu">
        <button onClick={pick(onMaximize)}>{maximized ? "Restore" : "Maximize"}</button>
        {!maximized && <button onClick={pick(onToggle)}>{expanded ? "Fold" : "Expand"}</button>}
        <button onClick={pick(onClose)}>Close</button>
      </div>
    </details>
  );
}

// The row's words when no package says more: the folder's name, as a tab shows it.
function TerminalFolderName({ name }: { name: string }) {
  return <>{`>_ ${name}`}</>;
}

function TerminalOff() {
  return <p className="empty">The terminal is off.</p>;
}
