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
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type SetStateAction,
  type SyntheticEvent,
} from "react";
import type { ShellProps } from "../../app.tsx";
import { definePackage, Slot } from "../../slots.tsx";
import { THREAD_DRAG_TYPE } from "../../drag.ts";
import { showingChats } from "../../socket.ts";
import { useTabLabel } from "../../branch-labels.ts";
import { OPEN_THREAD, useRunning, useSynced, type OpenThread, type Store } from "../../store.ts";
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
  minimizePane,
  moveThread,
  openAt,
  openBeside,
  openThread,
  resize,
  restorePane,
  selectThread,
  switchThread,
  terminalName,
  type Box,
  type Edge,
  type Layout,
  type Leaf,
  type Length,
  type Split,
} from "./layout.ts";
import { MinimizedBar } from "./minimized.tsx";
import { loadLayout, saveLayout } from "./saved.ts";
import "./panes.css";
import "./tab-close.css";

type Ctx = Pick<ShellProps, "store"> & { layout: Layout; setLayout: Dispatch<SetStateAction<Layout>> };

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

// Keyboard focus moves into the pane's message box once it has rendered,
// unless the chat just shown put it somewhere in the pane itself, such as on
// Deny for a once-only card. A closed tab's button has left the page and a
// pane-focus key comes from outside the pane, so both still reach the box.
function focusComposer(pane: string) {
  setTimeout(() => {
    const focused = document.activeElement as HTMLElement | null;
    const isAlreadyInPane = focused?.closest(`[data-pane="${pane}"]`) != null;
    if (isAlreadyInPane) return;
    document.querySelector<HTMLElement>(`[data-pane="${pane}"] textarea`)?.focus();
  });
}

// The URL's thread opens on load, so a link to a chat still works.
function initialLayout(): Layout {
  const thread = threadFromHash();
  return thread ? openThread(loadLayout(), thread) : loadLayout();
}

function PaneShell({ store, status, banner }: ShellProps) {
  const [layout, setLayout] = useState(initialLayout);
  const synced = useSynced(store);
  const current = activeThread(layout);
  const narrow = useNarrow();
  // The pane keys are attached once, so they read the layout through a ref.
  const latest = useRef(layout);
  latest.current = layout;
  const isNarrow = useRef(narrow);
  isNarrow.current = narrow;

  useEffect(() => {
    saveLayout(layout);
  }, [layout]);

  // Before the first replay every thread looks missing, so tabs are checked only after it.
  useEffect(() => {
    if (!synced) return;
    setLayout((now) => dropMissing(now, new Set(store.get().threads.keys())));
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
      if (thread) return setLayout((now) => openThread(now, thread));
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
      if (beside) return setLayout((now) => openBeside(now, thread));
      setLayout((now) => {
        const holder = leavesOf(now.root).find((leaf) => leaf.tabs.some((tab) => itemKey(tab) === from));
        return holder ? switchThread(now, holder.id, from, thread) : openThread(now, thread);
      });
    };
    window.addEventListener(OPEN_THREAD, onOpen);
    return () => window.removeEventListener(OPEN_THREAD, onOpen);
  }, []);

  // The core's key listener runs the pane commands on this layout. The ref
  // moves at once, so a second key before the next render sees the first.
  useEffect(() => {
    const change = (next: Layout) => {
      latest.current = next;
      setLayout(next);
      focusComposer(next.focused);
    };
    attachShell({ layout: () => latest.current, change, narrow: () => isNarrow.current });
    return () => attachShell(null);
  }, []);

  // Cmd or Ctrl-click opens a thread in a new pane to the right. A plain click
  // opens it here too, because the URL may already name it.
  function onThreadClick(thread: string, e: MouseEvent) {
    const beside = e.metaKey || e.ctrlKey;
    if (beside) e.preventDefault();
    setLayout((now) => (beside ? openBeside(now, thread) : openThread(now, thread)));
  }

  // With no pane yet, a chat dropped anywhere on the page opens in the first one.
  function acceptChatDrag(e: DragEvent) {
    if (e.dataTransfer.types.includes(THREAD_DRAG_TYPE)) e.preventDefault();
  }
  function openDroppedChat(e: DragEvent) {
    const thread = e.dataTransfer.getData(THREAD_DRAG_TYPE);
    if (!store.get().threads.has(thread)) return;
    e.preventDefault();
    setLayout((now) => openThread(now, thread));
  }

  const ctx: Ctx = { store, layout, setLayout };
  return (
    <div className="app">
      <Slot
        name="panel"
        keyedBy="threads"
        props={{ store, active: current, defaultWorkspace: status?.defaultWorkspace ?? "", version: status?.version ?? "", onThreadClick }}
      />
      <main className="chat" onDragOver={layout.root ? undefined : acceptChatDrag} onDrop={layout.root ? undefined : openDroppedChat}>
        {banner}
        {layout.root ? <PaneArea ctx={ctx} narrow={narrow} /> : <p className="empty">Pick a thread or start a new one.</p>}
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
      {inOrder.map(([leaf, box]) => {
        const isFocused = leaf.id === ctx.layout.focused;
        const shown = narrow && isFocused ? collapsed(ctx.layout)! : leaf;
        // A bar squeezed to no width in its split stands upright; one squeezed to no height runs across.
        const bar = !narrow && leaf.minimized ? (box.width.pct === 0 ? "vertical" : "horizontal") : null;
        const style = paneStyle(box, narrow, isFocused);
        return <LeafView key={leaf.id} leaf={shown} ctx={ctx} style={style} bar={bar} canMinimize={canMinimize && !bar} />;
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

type LeafProps = { leaf: Leaf; ctx: Ctx; style: CSSProperties; bar: "vertical" | "horizontal" | null; canMinimize: boolean };

function LeafView({ leaf, ctx, style, bar, canMinimize }: LeafProps) {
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

  // The closed tab's button leaves the page, so the caret goes to the composer
  // of whichever pane has focus now.
  function close(key: string) {
    const next = closeThread(layout, key);
    setLayout(next);
    focusComposer(next.focused);
  }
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
  // auxclick also fires for the right button, so only the middle one closes.
  function onAuxClick(e: MouseEvent, key: string) {
    if (e.button === 1) close(key);
  }

  return (
    <section
      data-pane={leaf.id}
      className={`pane${isFocused ? " focused" : ""}${bar ? " minimized" : ""}`}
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
          const label = { selected: index === leaf.active, onSelect: () => setLayout((now) => selectThread(now, key)), onClose: () => close(key) };
          return (
            <div
              key={key}
              className={index === leaf.active ? "tab active" : "tab"}
              draggable
              onDragStart={(e) => e.dataTransfer.setData(DRAG_TYPE, key)}
              onAuxClick={(e) => onAuxClick(e, key)}
            >
              {item.kind === "chat" ? <TabLabel store={store} thread={item.thread} {...label} /> : <TerminalTabLabel id={item.id} folder={item.folder} {...label} />}
              <TabMenu tab={key} leaf={leaf.id} setLayout={setLayout} />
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

type TabLabelProps = { store: Store; thread: string; selected: boolean; onSelect: () => void; onClose: () => void };

// Its own component, so a tab re-renders for its own thread's label and
// running state, and the pane under it for no thread's events.
function TabLabel({ store, thread, selected, onSelect, onClose }: TabLabelProps) {
  const label = useTabLabel(store, thread);
  const running = useRunning(store, thread);
  return (
    <>
      <button role="tab" aria-selected={selected} title={label?.full} onClick={onSelect}>
        {label?.shown ?? "Loading…"}
      </button>
      {running && <span className="running" title="Replying" />}
      <button
        className="tab-close"
        aria-label={`Close ${label?.full ?? "chat"}`}
        title="Close this tab. The chat stays in the sidebar and keeps running."
        onClick={onClose}
      >
        ×
      </button>
    </>
  );
}

function TerminalTabLabel({ id, folder, selected, onSelect, onClose }: Omit<TabLabelProps, "store" | "thread"> & { id: string; folder: string }) {
  const name = terminalName(folder);
  return (
    <>
      <button role="tab" aria-selected={selected} title={folder} onClick={onSelect}>
        <Slot name="tab.label" keyedBy="terminal" props={{ id, folder, name }} fallback={TerminalFolderName} />
      </button>
      <button className="tab-close" aria-label={`Close terminal ${name}`} title="Close this tab" onClick={onClose}>
        ×
      </button>
    </>
  );
}

// The tab's words when no package says more: the folder's name.
function TerminalFolderName({ name }: { name: string }) {
  return <>{`>_ ${name}`}</>;
}

// Shown where the terminal package's panel would draw, when that package is off.
function TerminalOff() {
  return <p className="empty">The terminal is off.</p>;
}

type TabMenuProps = { tab: string; leaf: string; setLayout: Ctx["setLayout"] };

function TabMenu({ tab, leaf, setLayout }: TabMenuProps) {
  const summary = useRef<HTMLElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // The menu is position: fixed so the tab strip can't clip it, which also
  // means it doesn't follow the strip's scroll. So it is placed under the ⋯
  // by hand, flipped up or pulled left to stay inside the window.
  const place = (event: SyntheticEvent<HTMLDetailsElement>) => {
    if (!event.currentTarget.open) return;
    const style = menu.current!.style;
    // Measured at the window's corner, where it has room for its natural size.
    style.left = "0px";
    style.top = "0px";
    const size = menu.current!.getBoundingClientRect();
    const anchor = summary.current!.getBoundingClientRect();
    const fitsBelow = anchor.bottom + size.height <= window.innerHeight;
    const top = fitsBelow ? anchor.bottom : anchor.top - size.height;
    const left = Math.min(anchor.left, window.innerWidth - size.width);
    style.left = `${Math.max(0, left)}px`;
    style.top = `${Math.max(0, top)}px`;
  };
  // Esc closes the open menu, and is the menu's, so it doesn't also stop a reply.
  const closeOnEsc = (event: KeyboardEvent<HTMLDetailsElement>) => {
    if (event.key !== "Escape" || !event.currentTarget.open) return;
    event.preventDefault();
    event.currentTarget.open = false;
    summary.current?.focus();
  };
  return (
    <details className="tab-menu" onToggle={place} onKeyDown={closeOnEsc}>
      <summary ref={summary} aria-label="Tab menu">⋯</summary>
      <div ref={menu} className="menu">
        <button onClick={() => setLayout((now) => moveThread(now, tab, leaf, "right"))}>Split right</button>
        <button onClick={() => setLayout((now) => moveThread(now, tab, leaf, "bottom"))}>Split down</button>
        <button onClick={() => setLayout((now) => closeThread(now, tab))}>Close</button>
      </div>
    </details>
  );
}

export const panes = definePackage({ id: "panes", slots: { shell: { render: PaneShell }, command: paneCommands, keybinding: paneKeys } });
