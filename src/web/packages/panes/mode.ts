// Whether the pane shell draws panes or one scrolling list of rows
// (docs/spec/mobile.md). Kept per browser, like the theme, because a phone and
// a laptop share one desk. Automatic shows the list below 700 px, where panes
// already collapse into one; Panes keeps that collapse; List shows the list at
// any width.
import { useSyncExternalStore } from "react";

export type LayoutMode = "automatic" | "panes" | "list";

const KEY = "desk.layout.mode";
// Told when this page changes the mode; another tab's change comes as "storage".
const CHANGED = "desk-layout-mode";
// Not by touch alone: an iPad in landscape with a keyboard works well with panes.
const NARROW = "(max-width: 699px)";

// Tests render without a browser, where there is no localStorage.
export function loadMode(): LayoutMode {
  if (typeof localStorage === "undefined") return "automatic";
  const saved = localStorage.getItem(KEY);
  return saved === "panes" || saved === "list" ? saved : "automatic";
}

export function saveMode(mode: LayoutMode): void {
  localStorage.setItem(KEY, mode);
  window.dispatchEvent(new Event(CHANGED));
}

export function showsList(mode: LayoutMode, narrow: boolean): boolean {
  if (mode === "list") return true;
  return mode === "automatic" && narrow;
}

function subscribe(onChange: () => void) {
  const query = matchMedia(NARROW);
  query.addEventListener("change", onChange);
  window.addEventListener(CHANGED, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    query.removeEventListener("change", onChange);
    window.removeEventListener(CHANGED, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function useListLayout(): boolean {
  const snapshot = () => showsList(loadMode(), matchMedia(NARROW).matches);
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
