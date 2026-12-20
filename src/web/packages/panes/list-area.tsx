// The list layout: every open chat and terminal as a row in one scrolling
// list (docs/spec/mobile.md). It reads the pane layout and changes it only as
// a tab does, by selecting or closing; expanding and folding are the list's
// own state. So widening the window brings back the same panes and splits.
import { useEffect, useRef, useState, useSyncExternalStore, type FocusEvent } from "react";
import { OPEN_THREAD, type OpenThread, type Store } from "../../store.ts";
import { activeKey, selectThread, type Layout } from "./layout.ts";
import { dropGone, expand, fold, loadList, markSeen, maximize, rows, saveList, type ListState, type Row } from "./list.ts";
import { attachList } from "./keys.ts";
import { ListRow, rowNeedsYou } from "./row.tsx";
import type { Ctx } from "./shell.tsx";
import { trackViewport } from "./viewport.ts";
import "./list.css";

// The shell's own close, so a row asks before ending what its tab holds
// (a terminal's shell, through panes.tab-close) exactly as a tab does.
type Props = { ctx: Ctx };

// Maximizing pushes one history entry marked with the row's key, so the
// phone's Back pops it and goes back to the list. Not Esc, which stops a reply.
const MARK = "deskListMaximized";
const COARSE = "(pointer: coarse)";

// Tests render without a browser, where there is no history.
function historyMark(): string | null {
  if (typeof history === "undefined") return null;
  return history.state?.[MARK] ?? null;
}

// The mark keeps the chat's URL, so the shell, which follows the focused
// chat in the URL, has no entry of its own to add on top of it.
function urlOf(row: Row): string | undefined {
  if (row.item.kind !== "chat") return undefined;
  return `${location.pathname}${location.search}#t-${row.item.thread}`;
}

// Whether a row fills the screen is this browser tab's history entry, so a
// reload keeps it, a fresh page starts at the list, and Back and Forward move
// between the two. The marked row shows expanded, as it was when maximized.
function followHistory(list: ListState, layout: Layout): ListState {
  const marked = historyMark();
  const isMarkedOpen = marked !== null && rows(layout).some((row) => row.key === marked);
  if (!isMarkedOpen) return maximize(list, null);
  return maximize(expand(list, marked), marked);
}

// The focused tab shows expanded when the list first opens, unless the saved
// list already expands some.
function initialList(layout: Layout): ListState {
  const restored = followHistory(dropGone(loadList(), layout), layout);
  const active = activeKey(layout);
  if (restored.expanded.length > 0 || !active) return restored;
  return expand(restored, active);
}

// Everything on the page but the maximized row is inert, so neither a screen
// reader nor Tab wanders behind it. Elements already inert are left alone, so
// putting the rest back never wakes something another part made inert. What
// sits beside the list's frame, the core's banners, stays in sight above the
// row (list.css), so it stays usable too: a red banner's Off still works.
function inertAround(node: HTMLElement, frame: HTMLElement): () => void {
  const made: HTMLElement[] = [];
  for (let at: Node = node; at.parentNode && at !== document.body; at = at.parentNode) {
    if (at === frame) continue;
    for (const sibling of at.parentNode.childNodes) {
      const isOther = sibling !== at && sibling.nodeType === 1;
      if (!isOther || (sibling as HTMLElement).inert) continue;
      (sibling as HTMLElement).inert = true;
      made.push(sibling as HTMLElement);
    }
  }
  return () => made.forEach((each) => (each.inert = false));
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
  const frame = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const nodes = useRef(new Map<string, HTMLElement>());
  const shown = rows(layout);
  const chats = shown.flatMap((row) => (row.item.kind === "chat" ? [row.key] : []));
  const needingKey = useNeeding(store, chats);
  const active = activeKey(layout);
  const shownActive = useRef(active);
  // The row the owner just expanded, brought into view once it has drawn.
  const reveal = useRef<string | null>(null);
  const maximizedRow = shown.find((row) => row.key === list.maximized);
  const needing = needingKey === "" ? [] : needingKey.split("\n");
  // Where the list was scrolled when a row filled the screen, and the row to show on coming back.
  const listScroll = useRef(0);
  const showOnReturn = useRef<string | null>(null);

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

  // The history entry follows the maximized row: pushed when one fills the
  // screen, replaced when another takes its place, and popped when the
  // owner goes back any other way than Back, so Back never lands on a dead entry.
  // A row closed while maximized only has its mark cleared: the shell pushes
  // the next chat's URL on top in the same commit, so going back would land
  // on the closed chat's URL and reopen it. Closing leaves list.maximized
  // naming the gone row until dropGone; going back sets it to null.
  useEffect(() => {
    const marked = historyMark();
    if (!maximizedRow) {
      if (marked === null) return;
      const wasClosed = list.maximized !== null;
      if (wasClosed) history.replaceState(null, "");
      else history.back();
      return;
    }
    if (marked === maximizedRow.key) return;
    // The entry under the mark names the same chat, as selecting its tab
    // would, so leaving the mark changes no hash and the shell moves no focus.
    const url = urlOf(maximizedRow);
    const here = `${location.pathname}${location.search}${location.hash}`;
    const isOtherChat = url !== undefined && url !== here;
    if (marked !== null) history.replaceState(null, "", url);
    else if (isOtherChat) history.pushState(null, "", url);
    history.pushState({ [MARK]: maximizedRow.key }, "", url);
  }, [maximizedRow?.key]);
  useEffect(() => {
    const onPop = () => setList((now) => followHistory(now, layout));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [layout]);
  // A chat's branch switcher, /fork or a subtask's Open shows another chat in
  // the same tab (the shell's switchThread), so a maximized row stays
  // maximized on the chat that took its place.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const { from, thread, beside } = (e as CustomEvent<OpenThread>).detail;
      if (beside) return;
      setList((now) => (now.maximized === from ? maximize(expand(fold(now, from), thread), thread) : now));
    };
    window.addEventListener(OPEN_THREAD, onOpen);
    return () => window.removeEventListener(OPEN_THREAD, onOpen);
  }, []);

  // The row that fills the screen leaves the list's flow, so the list's scroll
  // is put back by hand when it returns. Rows that came to need you meanwhile
  // were measured without it, and putting the same scroll back fires no
  // scroll event, so the chip is measured again here.
  const wasMaximized = useRef(maximizedRow !== undefined);
  useEffect(() => {
    const isMaximized = maximizedRow !== undefined;
    if (wasMaximized.current === isMaximized) return;
    wasMaximized.current = isMaximized;
    if (isMaximized || !area.current) return;
    area.current.scrollTop = listScroll.current;
    const key = showOnReturn.current;
    showOnReturn.current = null;
    if (key) nodes.current.get(key)?.scrollIntoView({ block: "nearest" });
    measure();
  }, [maximizedRow?.key]);
  useEffect(() => {
    const node = maximizedRow && nodes.current.get(maximizedRow.key);
    if (node && frame.current) return inertAround(node, frame.current);
  }, [maximizedRow?.key]);
  const isMaximized = maximizedRow !== undefined;
  useEffect(() => {
    if (!isMaximized) return;
    return trackViewport();
  }, [isMaximized]);

  // The chip counts only rows that need you and are scrolled out of sight.
  function measure() {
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
  // Maximizing does what tapping the row's tab does, as tapping the row does.
  function maximizeRow(key: string) {
    if (!maximizedRow) listScroll.current = area.current?.scrollTop ?? 0;
    setLayout((now) => selectThread(now, key));
    setList((now) => maximize(expand(now, key), key));
  }
  function restore() {
    setList((now) => maximize(now, null));
  }
  // "! N others need you" goes back to the list, scrolled to the first of them.
  function showOthers(key: string) {
    showOnReturn.current = needing.find((each) => each !== key) ?? null;
    restore();
  }
  // Typing in a row makes its tab the focused one, so the pane keys act on it.
  // On a touch screen it also maximizes the row: with the keyboard up, an
  // inline composer leaves about two lines of messages.
  function focusRow(key: string, event: FocusEvent<HTMLElement>) {
    setLayout((now) => (activeKey(now) === key ? now : selectThread(now, key)));
    const isTyping = event.target.nodeName === "TEXTAREA";
    const isTouch = matchMedia(COARSE).matches;
    if (isTyping && isTouch && maximizedRow?.key !== key) maximizeRow(key);
  }
  function keep(key: string, node: HTMLElement | null) {
    if (node) nodes.current.set(key, node);
    else nodes.current.delete(key);
  }

  // The pane keys act on rows while the list shows: Ctrl+M folds the focused
  // row, and "Maximize or restore row" goes through the same handlers as the
  // row's own buttons, so the history entry follows. Lent again after every
  // render, so the keys always reach the handlers that see the current list.
  useEffect(() => {
    attachList({
      fold: (key) => setList((now) => fold(now, key)),
      maximized: () => maximizedRow?.key ?? null,
      maximize: (key) => (key === null ? restore() : maximizeRow(key)),
    });
    return () => attachList(null);
  });

  // The chip floats over the list rather than in it, so its coming or going moves no row.
  return (
    <div ref={frame} className={maximizedRow ? "list-frame maximized" : "list-frame"}>
      {!maximizedRow && offScreen.length > 0 && (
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
              maximized={row.key === maximizedRow?.key}
              othersNeeding={needing.filter((each) => each !== row.key).length}
              seen={list.seen[row.key]}
              onToggle={() => toggle(row.key)}
              onMaximize={() => maximizeRow(row.key)}
              onRestore={restore}
              onShowOthers={() => showOthers(row.key)}
              isAsking={asking === row.key}
              onClose={() => close(row.key)}
              onEnd={() => close(row.key, true)}
              onKeep={cancelClose}
              onSeen={(ended) => setList((now) => markSeen(now, row.key, ended))}
              onFocus={(event) => focusRow(row.key, event)}
              nodeRef={(node) => keep(row.key, node)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
