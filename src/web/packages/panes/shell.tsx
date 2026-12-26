// The pane shell: the sidebar beside a tree of panes, each a row of tabs over
// one chat with its own composer, scroll and Stop button. It fills the core's
// shell slot; without it desk shows one chat at a time.
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type Dispatch,
  type DragEvent,
  type MouseEvent,
  type PointerEvent,
  type SetStateAction,
} from "react";
import type { ShellProps } from "../../app.tsx";
import { definePackage, Slot } from "../../slots.tsx";
import { THREAD_DRAG_TYPE } from "../../drag.ts";
import { showingChats } from "../../socket.ts";
import { inPlaceChatOf, OPEN_THREAD, useSynced, type OpenThread } from "../../store.ts";
import { closerFor } from "./close.ts";
import { attachShell, paneCommands, paneKeys } from "./keys.ts";
import {
  activeItem,
  activeThread,
  arrange,
  closeThread,
  collapsed,
  dropMissing,
  edgeAt,
  leaves as leavesOf,
  focusPane,
  itemKey,
  joinChatTab,
  minimizePane,
  moveThread,
  openAt,
  openBeside,
  openThread,
  resize,
  restorePane,
  selectThread,
  switchThread,
  type Box,
  type Edge,
  type Layout,
  type Leaf,
  type Length,
  type Split,
} from "./layout.ts";
import { FocusAnnouncer, focusWords } from "./announce.tsx";
import { followChatLinks } from "./links.ts";
import { ListArea } from "./list-area.tsx";
import { newChatCommands, paneMenuItems } from "./menu.ts";
import { MinimizedBar } from "./minimized.tsx";
import { useListLayout } from "./mode.ts";
import { loadLayout, saveLayout } from "./saved.ts";
import { TabLabel, TabMenu, TerminalOff, TerminalTabLabel } from "./tabs.tsx";
import "./menu.css";
import "./panes.css";
import "./tab-close.css";

// asking: the tab whose "End? Yes, No" is showing. close(key, true) is the Yes.
export type Ctx = Pick<ShellProps, "store"> & {
  layout: Layout;
  setLayout: Dispatch<SetStateAction<Layout>>;
  asking: string | null;
  close: (key: string, confirmed?: boolean) => void;
  cancelClose: () => void;
  selectTab: (key: string) => void;
  focusComposer: (pane: string) => void;
};

function threadFromHash(): string | null {
  if (typeof location === "undefined") return null;
  const match = location.hash.match(/^#t-(.+)$/);
  return match ? match[1]! : null;
}

// Below 700 px the splits collapse into one pane of tabs.
const NARROW = "(max-width: 699px)";

function subscribeToWidth(onChange: () => void) {
  const query = matchMedia(NARROW);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function useNarrow(): boolean {
  return useSyncExternalStore(subscribeToWidth, () => matchMedia(NARROW).matches, () => false);
}

// The URL's thread opens on load, so a link to a chat still works. Before the first
// replay no thread knows its chat, so a new tab here is named to join its chat's after it.
function initialLayout(chatOf: (thread: string) => string): { layout: Layout; added: string | null } {
  const saved = loadLayout();
  const thread = threadFromHash();
  if (!thread) return { layout: saved, added: null };
  const wasOpen = leavesOf(saved.root).some((leaf) => leaf.tabs.some((tab) => itemKey(tab) === thread));
  return { layout: openThread(saved, thread, chatOf), added: wasOpen ? null : thread };
}

function PaneShell({ store, status, banner }: ShellProps) {
  // A branch knows its chat, a record continued in place is its chat's (#127), a first thread is its own. openThread uses it so a chat has one tab.
  const chatOf = (thread: string) => store.get().threads.get(thread)?.chat ?? inPlaceChatOf(store.get(), thread) ?? thread;
  const [loaded] = useState(() => initialLayout(chatOf));
  const [layout, setLayout] = useState(loaded.layout);
  const addedOnLoad = useRef(loaded.added);
  const synced = useSynced(store);
  const current = activeThread(layout);
  const narrow = useNarrow();
  const showsList = useListLayout();
  // The pane keys are attached once, so they read the layout through a ref.
  const latest = useRef(layout);
  latest.current = layout;
  const isNarrow = useRef(narrow);
  isNarrow.current = narrow;
  const [asking, setAsking] = useState<string | null>(null);

  // Keyboard focus moves into the pane's message box, unless the chat just
  // shown put it somewhere in the pane itself, such as on Deny for a once-only
  // card. A closed tab's button has left the page and a pane-focus key comes
  // from outside the pane, so both still reach the box.
  // Asking for it is state, not a timer: a timer could fire after the page had
  // gone, as it did once a test had taken its fake page down. The effect runs
  // once the pane has rendered, after the effects of the chat in it, so a Deny
  // card has already taken the caret. A new object each time, so asking twice
  // for the same pane still moves it.
  const [composerWanted, setComposerWanted] = useState<{ pane: string } | null>(null);
  const focusComposer = (pane: string) => setComposerWanted({ pane });
  useEffect(() => {
    if (!composerWanted) return;
    const pane = composerWanted.pane;
    const focused = document.activeElement as HTMLElement | null;
    const isAlreadyInPane = focused?.closest(`[data-pane="${pane}"]`) != null;
    if (isAlreadyInPane) return;
    document.querySelector<HTMLElement>(`[data-pane="${pane}"] textarea`)?.focus();
  }, [composerWanted]);

  // The ref moves at once, so a second key before the next render sees the first.
  function change(next: Layout) {
    latest.current = next;
    setLayout(next);
    focusComposer(next.focused);
  }

  // A tab whose package says closing it loses something asks first; only the
  // browser tab where the owner closed it ends what it held, never one that
  // merely finds the tab gone from the shared saved layout.
  function closeTab(key: string, confirmed = false) {
    const item = leavesOf(latest.current.root).flatMap((leaf) => leaf.tabs).find((tab) => itemKey(tab) === key);
    if (!item) return;
    const closer = closerFor(item);
    const mustAsk = !confirmed && closer?.isRunning?.(item) === true;
    if (mustAsk) return setAsking(key);
    setAsking(null);
    change(closeThread(latest.current, key));
    closer?.end(item);
  }

  // A right-click selects its tab, as a left click would, so the keys the menu
  // shows act on it. The ref moves at once: the menu reads the layout in this
  // same event, before React renders.
  function selectTab(key: string) {
    latest.current = selectThread(latest.current, key);
    setLayout(latest.current);
  }

  useEffect(() => {
    saveLayout(layout);
  }, [layout]);

  // Before the first replay every thread looks missing and is its own chat, so
  // tabs are checked only after it.
  useEffect(() => {
    if (!synced) return;
    const thread = addedOnLoad.current;
    addedOnLoad.current = null;
    setLayout((now) => {
      const kept = dropMissing(now, new Set(store.get().threads.keys()));
      return thread ? joinChatTab(kept, thread, chatOf) : kept;
    });
  }, [synced, store]);

  // Every chat with a tab counts as open, visible or not: desk turns YOLO off
  // in a chat no tab has, after its grace period.
  const openThreads = leavesOf(layout.root).flatMap((leaf) => leaf.tabs.flatMap((tab) => (tab.kind === "chat" ? [tab.thread] : [])));
  const openKey = openThreads.join("\n");
  useEffect(() => {
    showingChats(store, openThreads);
  }, [store, openKey]);

  // The URL follows the chat you're in, and a changed URL opens its chat.
  const nothingOpen = !activeItem(layout);
  useEffect(() => {
    // A terminal in focus leaves the URL on the chat before it: clearing it
    // would overwrite that chat's history entry and break Back and reload.
    if (!current && nothingOpen) history.replaceState(null, "", location.pathname + location.search);
    if (!current) return;
    if (threadFromHash() !== current) location.hash = `#t-${current}`;
  }, [current, nothingOpen]);
  useEffect(() => {
    const onHashChange = () => {
      const thread = threadFromHash();
      if (thread) return openChat(thread, false);
      // Back can land on a bare URL while a chat is in focus; the keys read the chat from the URL.
      const focusedChat = activeThread(latest.current);
      if (location.hash === "" && focusedChat) history.replaceState(null, "", `${location.pathname}${location.search}#t-${focusedChat}`);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // A package asking to show a thread it made: in the tab it asked from, or beside.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const { from, thread, beside } = (e as CustomEvent<OpenThread>).detail;
      if (beside) return openChat(thread, true);
      setLayout((now) => {
        const holder = leavesOf(now.root).find((leaf) => leaf.tabs.some((tab) => itemKey(tab) === from));
        return holder ? switchThread(now, holder.id, from, thread) : openThread(now, thread, chatOf);
      });
    };
    window.addEventListener(OPEN_THREAD, onOpen);
    return () => window.removeEventListener(OPEN_THREAD, onOpen);
  }, []);

  // A question about a tab that has since gone has no tab to answer it.
  useEffect(() => {
    const stillOpen = leavesOf(layout.root).some((leaf) => leaf.tabs.some((tab) => itemKey(tab) === asking));
    if (asking !== null && !stillOpen) setAsking(null);
  }, [layout, asking]);

  // The core's key listener runs the pane commands on this layout.
  useEffect(() => {
    attachShell({ layout: () => latest.current, change, close: closeTab, narrow: () => isNarrow.current });
    return () => attachShell(null);
  }, []);

  // Every way of opening a chat ends here: the sidebar, search, links in
  // chats, cards and notices, Back, and packages asking. A chat already open,
  // in a minimized pane too, gets its tab focused; beside moves its tab to a
  // new pane rather than copying it.
  function openChat(thread: string, beside: boolean) {
    setLayout((now) => (beside ? openBeside(now, thread) : openThread(now, thread, chatOf)));
  }

  // Cmd or Ctrl-click opens a thread in a new pane to the right. The URL then
  // follows the focused chat, so the link itself goes nowhere.
  function onThreadClick(thread: string, e: MouseEvent) {
    e.preventDefault();
    openChat(thread, e.metaKey || e.ctrlKey);
  }

  useEffect(() => { return followChatLinks(openChat); }, []);

  // With no pane yet, a chat dropped anywhere on the page opens in the first one.
  function acceptChatDrag(e: DragEvent) {
    if (e.dataTransfer.types.includes(THREAD_DRAG_TYPE)) e.preventDefault();
  }
  function openDroppedChat(e: DragEvent) {
    const thread = e.dataTransfer.getData(THREAD_DRAG_TYPE);
    if (!store.get().threads.has(thread)) return;
    e.preventDefault();
    openChat(thread, false);
  }

  const ctx: Ctx = { store, layout, setLayout, asking, close: closeTab, cancelClose: () => setAsking(null), selectTab, focusComposer };
  return (
    <div className="app">
      <Slot
        name="panel"
        keyedBy="threads"
        props={{ store, active: current, defaultWorkspace: status?.defaultWorkspace ?? "", version: status?.version ?? "", onThreadClick }}
      />
      <main
        className="chat"
        data-menu={layout.root ? undefined : "pane"}
        data-leaf={layout.root ? undefined : ""}
        onDragOver={layout.root ? undefined : acceptChatDrag}
        onDrop={layout.root ? undefined : openDroppedChat}
      >
        {banner}
        {!layout.root && <p className="empty">Pick a thread or start a new one.</p>}
        {layout.root && (showsList ? <ListArea ctx={ctx} /> : <PaneArea ctx={ctx} narrow={narrow} />)}
      </main>
    </div>
  );
}

// The panes are one flat list placed by their boxes, not nested like the tree,
// so a change to the tree never remounts a pane and its draft, scroll and focus
// stay. The list keeps the order panes first appeared in, so React never moves
// one either: moving a node would blur it and lose its scroll.
function PaneArea({ ctx, narrow }: { ctx: Ctx; narrow: boolean }) {
  const { leaves, splits } = arrange(ctx.layout.root);
  const seen = useRef<string[]>([]);
  const ids = leaves.map(([leaf]) => leaf.id);
  const kept = seen.current.filter((id) => ids.includes(id));
  const added = ids.filter((id) => !kept.includes(id));
  seen.current = [...kept, ...added];
  const inOrder = seen.current.map((id) => leaves.find(([leaf]) => leaf.id === id)!);
  const showsSplits = !narrow && leaves.length > 1;
  // Minimizing applies only where the splits show, and never to the last open pane.
  const openCount = leaves.filter(([leaf]) => !leaf.minimized).length;
  const canMinimize = !narrow && openCount > 1;
  return (
    <div className={showsSplits ? "panes split" : "panes"}>
      <FocusAnnouncer words={showsSplits ? focusWords(ctx.store, ctx.layout) : ""} />
      {inOrder.map(([leaf, box]) => {
        const isFocused = leaf.id === ctx.layout.focused;
        // Numbered in reading order, as the pane-focus keys count them.
        const name = showsSplits ? `Pane ${ids.indexOf(leaf.id) + 1} of ${ids.length}${isFocused ? ", focused" : ""}` : undefined;
        const shown = narrow && isFocused ? collapsed(ctx.layout)! : leaf;
        // A bar squeezed to no width in its split stands upright; one squeezed to no height runs across.
        const bar = !narrow && leaf.minimized ? (box.width.pct === 0 ? "vertical" : "horizontal") : null;
        const style = paneStyle(box, narrow, isFocused);
        return <LeafView key={leaf.id} leaf={shown} ctx={ctx} style={style} bar={bar} canMinimize={canMinimize && !bar} name={name} />;
      })}
      {showsSplits &&
        splits.map(([split, box]) => (
          <div
            key={split.id}
            className={`divider ${split.direction}`}
            style={dividerStyle(split, box)}
            onPointerDown={(e) => startResize(e, split, box, ctx.setLayout)}
          />
        ))}
    </div>
  );
}

function css(length: Length, shiftPx = 0): string {
  return `calc(${length.pct}% + ${length.px + shiftPx}px)`;
}

// Narrow screens show only the focused pane, holding every tab; the others
// stay mounted but hidden, so their drafts are there when the window widens.
function paneStyle(box: Box, narrow: boolean, isFocused: boolean): CSSProperties {
  if (!narrow) return { left: css(box.left), top: css(box.top), width: css(box.width), height: css(box.height) };
  if (isFocused) return { left: 0, top: 0, width: "100%", height: "100%" };
  return { display: "none" };
}

// A divider straddles the line between its split's two panes.
function dividerStyle(split: Split, box: Box): CSSProperties {
  if (split.direction === "row") {
    const x = { pct: box.left.pct + box.width.pct * split.ratio, px: box.left.px + box.width.px * split.ratio };
    return { left: css(x, -2), top: css(box.top), height: css(box.height) };
  }
  const y = { pct: box.top.pct + box.height.pct * split.ratio, px: box.top.px + box.height.px * split.ratio };
  return { top: css(y, -2), left: css(box.left), width: css(box.width) };
}

// Dragging a divider sets its split's ratio from where the pointer is in the
// split, whose box in pixels is its share of the whole pane area.
function startResize(e: PointerEvent<HTMLElement>, split: Split, box: Box, setLayout: Ctx["setLayout"]) {
  e.preventDefault();
  const area = e.currentTarget.parentElement!.getBoundingClientRect();
  const left = area.left + (area.width * box.left.pct) / 100 + box.left.px;
  const top = area.top + (area.height * box.top.pct) / 100 + box.top.px;
  const width = (area.width * box.width.pct) / 100 + box.width.px;
  const height = (area.height * box.height.pct) / 100 + box.height.px;
  const onMove = (move: { clientX: number; clientY: number }) => {
    const ratio = split.direction === "row" ? (move.clientX - left) / width : (move.clientY - top) / height;
    setLayout((now) => resize(now, split.id, ratio));
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

const DRAG_TYPE = "application/x-desk-tab";

// A pane tab or a sidebar chat row is being dragged.
const isOurDrag = (e: DragEvent) => e.dataTransfer.types.includes(DRAG_TYPE) || e.dataTransfer.types.includes(THREAD_DRAG_TYPE);

// name: what a screen reader calls the pane while several show.
type LeafProps = { leaf: Leaf; ctx: Ctx; style: CSSProperties; bar: "vertical" | "horizontal" | null; canMinimize: boolean; name?: string };

function LeafView({ leaf, ctx, style, bar, canMinimize, name }: LeafProps) {
  const { store, layout, setLayout } = ctx;
  const [dropEdge, setDropEdge] = useState<Edge | null>(null);
  const shown = leaf.tabs[leaf.active]!;
  const isFocused = leaf.id === layout.focused;

  // Over the tab bar a dragged tab joins the tabs; over the chat, the nearest edge decides.
  function onDragOver(e: DragEvent<HTMLElement>, edge: Edge) {
    if (!isOurDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropEdge(edge);
  }
  function onDragLeave(e: DragEvent<HTMLElement>) {
    const stillInside = e.currentTarget.contains(e.relatedTarget as Node | null);
    if (!stillInside) setDropEdge(null);
  }
  function onDrop(e: DragEvent<HTMLElement>, edge: Edge) {
    const key = e.dataTransfer.getData(DRAG_TYPE);
    const thread = e.dataTransfer.getData(THREAD_DRAG_TYPE);
    e.preventDefault();
    e.stopPropagation();
    setDropEdge(null);
    if (key) return setLayout((now) => moveThread(now, key, leaf.id, edge));
    // The id comes from whoever started the drag, which may be another window or site.
    const isKnownChat = store.get().threads.has(thread);
    if (isKnownChat) setLayout((now) => openAt(now, thread, leaf.id, edge));
  }
  const edgeOf = (e: DragEvent<HTMLElement>) => edgeAt(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());

  const { asking, close, cancelClose, focusComposer } = ctx;
  // Focus moves to an open pane, and back here when this pane is restored.
  function minimize() {
    const next = minimizePane(layout, leaf.id);
    setLayout(next);
    focusComposer(next.focused);
  }
  function restore() {
    setLayout((now) => restorePane(now, leaf.id));
    focusComposer(leaf.id);
  }
  // Narrow, the focused pane's strip shows every pane's tabs; each still belongs
  // to the pane that holds it, which the menu and Split act on.
  function holderOf(key: string): string {
    const holder = leavesOf(layout.root).find((each) => each.tabs.some((tab) => itemKey(tab) === key));
    return holder?.id ?? leaf.id;
  }
  // auxclick also fires for the right button, so only the middle one closes.
  function onAuxClick(e: MouseEvent, key: string) {
    if (e.button === 1) close(key);
  }

  return (
    <section
      data-pane={leaf.id}
      className={`pane${isFocused ? " focused" : ""}${bar ? " minimized" : ""}`}
      role={name ? "region" : undefined}
      aria-label={name}
      data-menu="pane"
      data-leaf={leaf.id}
      style={style}
      onMouseDown={() => setLayout((now) => focusPane(now, leaf.id))}
      onFocus={() => setLayout((now) => focusPane(now, leaf.id))}
      onDragOver={(e) => onDragOver(e, edgeOf(e))}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(e, edgeOf(e))}
    >
      {bar && <MinimizedBar store={store} leaf={leaf} direction={bar} onRestore={restore} />}
      {dropEdge && <div className={`drop-hint ${dropEdge}`} />}
      <div className="tabs" role="tablist" onDragOver={(e) => onDragOver(e, "middle")} onDrop={(e) => onDrop(e, "middle")}>
        {leaf.tabs.map((item, index) => {
          const key = itemKey(item);
          const holder = holderOf(key);
          const label = { selected: index === leaf.active, onSelect: () => setLayout((now) => selectThread(now, key)), onClose: () => close(key) };
          const ask = { isAsking: asking === key, onEnd: () => close(key, true), onKeep: cancelClose };
          return (
            <div
              key={key}
              className={index === leaf.active ? "tab active" : "tab"}
              draggable
              onDragStart={(e) => e.dataTransfer.setData(DRAG_TYPE, key)}
              data-menu="tab"
              data-tab={key}
              data-leaf={holder}
              onContextMenu={() => ctx.selectTab(key)}
              onAuxClick={(e) => onAuxClick(e, key)}
            >
              {item.kind === "chat" ? <TabLabel store={store} thread={item.thread} {...label} /> : <TerminalTabLabel id={item.id} folder={item.folder} {...label} {...ask} />}
              <TabMenu tab={key} leaf={holder} setLayout={setLayout} onClose={() => close(key)} />
            </div>
          );
        })}
        {canMinimize && (
          <button className="pane-minimize" aria-label="Minimize pane" title="Minimize this pane to a bar (Ctrl+M)" onClick={minimize}>
            –
          </button>
        )}
      </div>
      {/* Only the focused pane's composer takes the caret, so keyboard focus and the focused pane agree. */}
      <Slot
        key={itemKey(shown)}
        name="panel"
        keyedBy={shown.kind}
        props={shown.kind === "chat" ? { store, thread: shown.thread, autoFocus: isFocused } : { id: shown.id, folder: shown.folder, autoFocus: isFocused }}
        fallback={shown.kind === "terminal" ? TerminalOff : undefined}
      />
    </section>
  );
}

// panes.tab-close: a package that owns a kind of tab says what closing one
// means (see close.ts). The terminal package ends its shell through it.
export const panes = definePackage({
  id: "panes",
  defines: { "panes.tab-close": { kind: "many", keyedBy: "kind" } },
  slots: { shell: { render: PaneShell }, command: [...paneCommands, ...newChatCommands], keybinding: paneKeys, "context.menu": paneMenuItems },
});
