// One row of the list layout: a one-line header that is a disclosure button,
// and, when expanded, the same panel a pane shows. A folded row mounts no chat
// and no terminal; it says only its title, its state and, when that helps, a
// snippet: the ask that needs you, or the first line of a reply you haven't seen.
import { useEffect, useRef, useSyncExternalStore, type Ref } from "react";
import { useTabLabel } from "../../branch-labels.ts";
import { replyText } from "../../../llm/content.ts";
import { Slot } from "../../slots.tsx";
import { useRunning, useSynced, type Store } from "../../store.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { terminalName } from "./layout.ts";
import type { Row } from "./list.ts";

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

export function needsYou(summary: RowSummary): boolean {
  return summary.ask !== null || summary.failed;
}

// Needs you wins over replying, and replying over a new reply. seen is
// undefined until the row has recorded what it first showed, so opening the
// list doesn't mark every old reply new.
function rowState(summary: RowSummary, running: boolean, seen: string | undefined): RowState {
  if (needsYou(summary)) return "needs";
  if (running) return "replying";
  const hasUnseen = summary.ended !== null && seen !== undefined && seen !== summary.ended;
  return hasUnseen ? "new" : "quiet";
}

function useRowSummary(store: Store, thread: string): RowSummary {
  const snapshot = () => rowSummary(store.get().events.get(thread) ?? NO_EVENTS);
  return useSyncExternalStore((fn) => store.subscribe(`thread:${thread}`, fn), snapshot, snapshot);
}

const GLYPHS: Record<RowState, string> = { needs: "!", replying: "◐", new: "●", quiet: "" };
const WORDS: Record<RowState, string> = { needs: "needs you", replying: "replying", new: "new reply", quiet: "" };

type Props = {
  store: Store;
  row: Row;
  expanded: boolean;
  seen: string | undefined;
  onToggle: () => void;
  onClose: () => void;
  onSeen: (ended: string) => void;
  onFocus: () => void;
  nodeRef: Ref<HTMLElement>;
};

export function ListRow({ store, row, expanded, seen, onToggle, onClose, onSeen, onFocus, nodeRef }: Props) {
  const { key, item } = row;
  // A hook can't be skipped, so a terminal asks about no thread and ignores the answer.
  const thread = item.kind === "chat" ? item.thread : "";
  const chatLabel = useTabLabel(store, thread);
  const summary = useRowSummary(store, thread);
  const running = useRunning(store, thread);
  const synced = useSynced(store);
  const name = item.kind === "terminal" ? terminalName(item.folder) : "";
  const title = item.kind === "chat" ? (chatLabel?.full ?? "chat") : `terminal ${name}`;
  const state = rowState(summary, running, seen);
  const snippet = state === "needs" ? (summary.ask ?? "The reply failed") : state === "new" ? summary.reply : "";

  // What an expanded row shows counts as seen, and so does what a row showed when it first appeared.
  useEffect(() => {
    const isChat = item.kind === "chat";
    const isUnrecorded = seen === undefined;
    const isShowingNewer = expanded && seen !== (summary.ended ?? "");
    if (synced && isChat && (isUnrecorded || isShowingNewer)) onSeen(summary.ended ?? "");
  }, [synced, expanded, seen, summary.ended]);

  const headId = `row-head-${key}`;
  const boxId = `row-box-${key}`;
  return (
    <section ref={nodeRef} className={`list-row ${state}${expanded ? " expanded" : ""}`} data-row={key}>
      <div className="row-head" data-menu="tab" data-tab={key} data-leaf={row.leaf}>
        <button id={headId} className="row-toggle" aria-expanded={expanded} aria-controls={boxId} onClick={onToggle}>
          <span className="row-glyph" aria-hidden="true">
            {GLYPHS[state]}
          </span>
          <span className="row-title">
            {item.kind === "chat" ? (chatLabel?.shown ?? "Loading…") : <Slot name="tab.label" keyedBy="terminal" props={{ id: item.id, folder: item.folder, name }} fallback={TerminalFolderName} />}
          </span>
          {WORDS[state] && <span className="row-words">, {WORDS[state]}</span>}
          {snippet && <span className="row-snippet">{snippet}</span>}
        </button>
        <RowMenu title={title} expanded={expanded} onToggle={onToggle} onClose={onClose} />
      </div>
      {expanded && (
        <div id={boxId} className="row-box" role="region" aria-labelledby={headId} onFocus={onFocus}>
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

type MenuProps = { title: string; expanded: boolean; onToggle: () => void; onClose: () => void };

// The touch route to a row's actions, beside the long-press the tab mark gives.
function RowMenu({ title, expanded, onToggle, onClose }: MenuProps) {
  const details = useRef<HTMLDetailsElement>(null);
  const pick = (action: () => void) => () => {
    details.current!.open = false;
    action();
  };
  return (
    <details ref={details} className="row-menu">
      <summary aria-label={`Menu for ${title}`}>⋯</summary>
      <div className="menu">
        <button onClick={pick(onToggle)}>{expanded ? "Fold" : "Expand"}</button>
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
