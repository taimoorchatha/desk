// The layout is kept in localStorage, so a reload brings back the same panes.
// What's read back is checked, because an old or hand-edited value must not
// break the page: anything that isn't a valid tree starts empty.
import { EMPTY_LAYOUT, settle, type Layout, type Pane } from "./layout.ts";

const KEY = "desk.panes";

function isItem(tab: any): boolean {
  if (tab?.kind === "chat") return typeof tab.thread === "string";
  return tab?.kind === "terminal" && typeof tab.id === "string" && typeof tab.folder === "string";
}

function isPane(value: any): value is Pane {
  if (typeof value?.id !== "string") return false;
  if (value.type === "split") {
    const hasDirection = value.direction === "row" || value.direction === "column";
    return hasDirection && typeof value.ratio === "number" && isPane(value.first) && isPane(value.second);
  }
  if (value.type !== "leaf" || !Array.isArray(value.tabs)) return false;
  const tabsValid = value.tabs.every(isItem);
  const activeValid = Number.isInteger(value.active) && value.active >= 0 && value.active < value.tabs.length;
  // Layouts saved before panes could be minimized have no minimized field.
  const minimizedValid = value.minimized === undefined || typeof value.minimized === "boolean";
  return tabsValid && activeValid && minimizedValid;
}

export function parseLayout(text: string | null): Layout {
  try {
    const saved = JSON.parse(text ?? "null");
    if (!isPane(saved?.root)) return EMPTY_LAYOUT;
    return settle(saved.root, saved.main, saved.focused);
  } catch {
    return EMPTY_LAYOUT;
  }
}

// Tests render without a browser, where there is no localStorage.
export function loadLayout(): Layout {
  if (typeof localStorage === "undefined") return EMPTY_LAYOUT;
  return parseLayout(localStorage.getItem(KEY));
}

export function saveLayout(layout: Layout): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(KEY, JSON.stringify(layout));
}
