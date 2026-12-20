// The parts of a pane's tab strip: a chat's tab, a terminal's tab, and the ⋯
// menu on each. Split from shell.tsx, which lays the panes out.
import { useRef, type Dispatch, type KeyboardEvent, type SetStateAction, type SyntheticEvent } from "react";
import { useTabLabel } from "../../branch-labels.ts";
import { Slot } from "../../slots.tsx";
import { useRunning, type Store } from "../../store.ts";
import { closeThread, moveThread, terminalName, type Layout } from "./layout.ts";

export type TabLabelProps = { store: Store; thread: string; selected: boolean; onSelect: () => void; onClose: () => void };

// Its own component, so a tab re-renders for its own thread's label and
// running state, and the pane under it for no thread's events.
export function TabLabel({ store, thread, selected, onSelect, onClose }: TabLabelProps) {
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

export function TerminalTabLabel({ id, folder, selected, onSelect, onClose }: Omit<TabLabelProps, "store" | "thread"> & { id: string; folder: string }) {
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
export function TerminalOff() {
  return <p className="empty">The terminal is off.</p>;
}

type TabMenuProps = { tab: string; leaf: string; setLayout: Dispatch<SetStateAction<Layout>> };

export function TabMenu({ tab, leaf, setLayout }: TabMenuProps) {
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
