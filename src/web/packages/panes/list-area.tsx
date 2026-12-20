// The list layout: every open chat and terminal as a row in one scrolling
// list (docs/spec/mobile.md). It reads the pane layout and changes it only as
// a tab does, by selecting or closing; expanding and folding are the list's
// own state. So widening the window brings back the same panes and splits.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Store } from "../../store.ts";
import { activeKey, selectThread, type Layout } from "./layout.ts";
import { dropGone, expand, fold, loadList, markSeen, rows, saveList, type ListState } from "./list.ts";
import { ListRow, rowNeedsYou } from "./row.tsx";
import type { Ctx } from "./shell.tsx";
import "./list.css";

// The shell's own close, so a row asks before ending what its tab holds
// (a terminal's shell, through panes.tab-close) exactly as a tab does.
type Props = { ctx: Ctx };

// The focused tab shows expanded when the list first opens, unless the saved list already expands some.
function initialList(layout: Layout): ListState {
  const saved = dropGone(loadList(), layout);
  const active = activeKey(layout);
  if (saved.expanded.length > 0 || !active) return saved;
  return expand(saved, active);
}

// The chats that need the owner, in the list's order, as one string so
// other threads' events and live text re-render nothing. "threads" changes
// on every event, so a chat started under a row that asks is counted too.
function useNeeding(store: Store, threads: string[]): string {
  const subscribe = (fn: () => void) => {
    const keys = ["threads", ...threads.map((thread) => `thread:${thread}`)];
    const unsubscribes = keys.map((key) => store.subscribe(key, fn));
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
  const snapshot = () => threads.filter((thread) => rowNeedsYou(store.get(), thread)).join("\n");
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

type Rect = { top: number; bottom: number };

function isOffScreen(row: Rect, view: Rect): boolean {
  return row.bottom <= view.top || row.top >= view.bottom;
}

export function ListArea({ ctx }: Props) {
  const { store, layout, setLayout, asking, close, cancelClose } = ctx;
  const [list, setList] = useState(() => initialList(layout));
  const [offScreen, setOffScreen] = useState<string[]>([]);
  const area = useRef<HTMLDivElement>(null);
  const nodes = useRef(new Map<string, HTMLElement>());
  const shown = rows(layout);
  const chats = shown.flatMap((row) => (row.item.kind === "chat" ? [row.key] : []));
  const needingKey = useNeeding(store, chats);
  const active = activeKey(layout);
  const shownActive = useRef(active);
  // The row the owner just expanded, brought into view once it has drawn.
  const reveal = useRef<string | null>(null);

  useEffect(() => {
    saveList(list);
  }, [list]);
  useEffect(() => {
    setList((now) => dropGone(now, layout));
  }, [layout]);

  // A tab that becomes the focused one, picked in the sidebar or newly
  // opened, shows expanded and in view, as it would in a pane.
  useEffect(() => {
    if (shownActive.current === active || !active) return;
    shownActive.current = active;
    setList((now) => expand(now, active));
    nodes.current.get(active)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  // An expanded row grows downward, and folding the oldest above it moves it
  // up, so the whole box is brought into view where the owner tapped.
  useEffect(() => {
    const key = reveal.current;
    reveal.current = null;
    if (key) nodes.current.get(key)?.scrollIntoView({ block: "nearest" });
  }, [list.expanded]);

  // The chip counts only rows that need you and are scrolled out of sight.
  function measure() {
    const needing = needingKey === "" ? [] : needingKey.split("\n");
    if (needing.length === 0 || !area.current) return setOffScreen((now) => (now.length === 0 ? now : []));
    const view = area.current.getBoundingClientRect();
    const hidden = needing.filter((key) => {
      const node = nodes.current.get(key);
      return node !== undefined && isOffScreen(node.getBoundingClientRect(), view);
    });
    setOffScreen((now) => (now.join("\n") === hidden.join("\n") ? now : hidden));
  }
  useEffect(measure, [needingKey, layout, list.expanded]);

  // Tapping a folded row does what tapping its tab does, then expands it.
  function toggle(key: string) {
    if (list.expanded.includes(key)) return setList((now) => fold(now, key));
    setLayout((now) => selectThread(now, key));
    setList((now) => expand(now, key));
    reveal.current = key;
  }
  // Typing in a row makes its tab the focused one, so the pane keys act on it.
  function focusRow(key: string) {
    setLayout((now) => (activeKey(now) === key ? now : selectThread(now, key)));
  }
  function keep(key: string, node: HTMLElement | null) {
    if (node) nodes.current.set(key, node);
    else nodes.current.delete(key);
  }

  // The chip floats over the list rather than in it, so its coming or going moves no row.
  return (
    <div className="list-frame">
      {offScreen.length > 0 && (
        <button className="needs-chip" onClick={() => nodes.current.get(offScreen[0]!)?.scrollIntoView({ block: "nearest" })}>
          ! {offScreen.length} {offScreen.length === 1 ? "needs" : "need"} you
        </button>
      )}
      <div ref={area} className="list-area" onScroll={measure}>
        <div className="list">
          {shown.map((row) => (
            <ListRow
              key={row.key}
              store={store}
              row={row}
              expanded={list.expanded.includes(row.key)}
              seen={list.seen[row.key]}
              onToggle={() => toggle(row.key)}
              isAsking={asking === row.key}
              onClose={() => close(row.key)}
              onEnd={() => close(row.key, true)}
              onKeep={cancelClose}
              onSeen={(ended) => setList((now) => markSeen(now, row.key, ended))}
              onFocus={() => focusRow(row.key)}
              nodeRef={(node) => keep(row.key, node)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
