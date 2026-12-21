// Putting the thread list away. On a wide window it is hidden, a choice kept
// per browser in localStorage under one key. Under 700 px, where the panes
// become rows (docs/spec/mobile.md), the list is a drawer under the top bar
// instead and the stored choice waits for a wide window; nothing there may
// change it, since its effect would only show later, as a surprise. A command
// and Mod+B act from anywhere, on whichever the width has, so both are module
// state rather than React state (as the palette's is).
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import type { Command, Keybinding } from "../../slots.tsx";

const STORAGE_KEY = "desk.sidebar";
const HIDE_LABEL = "Hide sidebar";
const SHOW_LABEL = "Show sidebar";
const listeners = new Set<() => void>();

// The width where the panes become rows (panes/mode.ts) and sidebar.css's drawer starts.
const NARROW = "(max-width: 699px)";

// Tests render without a browser, where there is no matchMedia.
export function isNarrowWindow(): boolean {
  return typeof matchMedia !== "undefined" && matchMedia(NARROW).matches;
}

function subscribeToWidth(onChange: () => void) {
  if (typeof matchMedia === "undefined") return () => {};
  const query = matchMedia(NARROW);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export function useNarrow(): boolean {
  return useSyncExternalStore(subscribeToWidth, isNarrowWindow, () => false);
}

let drawerOpen = false;

export function isDrawerOpen(): boolean {
  return drawerOpen;
}

export function setDrawerOpen(open: boolean): void {
  drawerOpen = open;
  for (const listener of listeners) listener();
}

export function useDrawerOpen(): boolean {
  return useSyncExternalStore(subscribe, isDrawerOpen, () => false);
}

export function isSidebarHidden(): boolean {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem(STORAGE_KEY) === "hidden";
}

export function setSidebarHidden(hidden: boolean): void {
  if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, hidden ? "hidden" : "shown");
  for (const listener of listeners) listener();
}

// Another tab writes the same key, and the browser tells this one by a storage
// event; without it this tab would show a stale list until its next re-render.
function subscribe(listener: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    const isOurKey = e.key === STORAGE_KEY || e.key === null;
    if (isOurKey) listener();
  };
  listeners.add(listener);
  globalThis.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener("storage", onStorage);
  };
}

export function useSidebarHidden(): boolean {
  return useSyncExternalStore(subscribe, isSidebarHidden, () => false);
}

// The palette asks for the title each time it lists commands, so a getter
// keeps it in step with the state.
export const sidebarCommand: Command = {
  id: "threads.sidebar",
  get title() {
    if (isNarrowWindow()) return isDrawerOpen() ? "Hide threads" : "Show threads";
    return isSidebarHidden() ? SHOW_LABEL : HIDE_LABEL;
  },
  run: async () => {
    if (isNarrowWindow()) return setDrawerOpen(!isDrawerOpen());
    setSidebarHidden(!isSidebarHidden());
  },
};

export const sidebarKeys: Keybinding[] = [{ keys: "Mod+B", command: sidebarCommand.id, inInputs: true }];

// A control that was just used goes away with the thing it hid or showed, so
// the focus moves to the control that replaces it. flushSync puts that control
// on the page before this returns: a timer that waited for it could fire after
// the page was gone, as it did once a test had taken its fake page down.
function toggleAndFocus(hidden: boolean, label: string) {
  flushSync(() => setSidebarHidden(hidden));
  document.querySelector<HTMLElement>(`[data-sidebar-control="${label}"]`)?.focus();
}

export function HideControl() {
  const hide = () => toggleAndFocus(true, SHOW_LABEL);
  return (
    <button className="hide-sidebar" data-sidebar-control={HIDE_LABEL} aria-label={HIDE_LABEL} aria-expanded={true} title={`${HIDE_LABEL} (Mod+B)`} onClick={hide}>
      <span aria-hidden="true">«</span>
    </button>
  );
}

// Why a list out of sight still wants a look: a chat is waiting on the owner,
// or a chat under another finished. Neither must ever stay out of sight, so the
// strip here and the phone's closed drawer (sidebar.tsx) both say it.
export function outOfSightReasons(needsYou: boolean, finished: boolean): string[] {
  return [needsYou && "a chat needs you", finished && "a chat under another finished"].filter((reason) => reason !== false);
}

// What stands in for the list: a slim strip with one button, with a dot for
// any of the reasons above.
export function CollapsedSidebar({ needsYou, finished }: { needsYou: boolean; finished: boolean }) {
  const show = () => toggleAndFocus(false, HIDE_LABEL);
  const reasons = outOfSightReasons(needsYou, finished);
  const hasReason = reasons.length > 0;
  const label = hasReason ? `${SHOW_LABEL} (${reasons.join("; ")})` : SHOW_LABEL;
  return (
    <nav className="sidebar collapsed" aria-label="Threads">
      <button className="show-sidebar" data-sidebar-control={SHOW_LABEL} aria-label={label} aria-expanded={false} title={`${label} (Mod+B)`} onClick={show}>
        <span aria-hidden="true">»</span>
        {hasReason && <span className="needs-you-dot" aria-hidden="true" />}
      </button>
    </nav>
  );
}
