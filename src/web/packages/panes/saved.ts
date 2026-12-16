// The layout is kept in localStorage, so a reload brings back the same panes.
// What's read back is checked, because an old or hand-edited value must not
// break the page: anything that isn't a valid tree starts empty.
import { EMPTY_LAYOUT, leaves, type Layout, type Pane } from "./layout.ts";

const KEY = "desk.panes";

function isPane(value: any): value is Pane {
  if (typeof value?.id !== "string") return false;
  if (value.type === "split") {
    const hasDirection = value.direction === "row" || value.direction === "column";
    return hasDirection && typeof value.ratio === "number" && isPane(value.first) && isPane(value.second);
  }
  if (value.type !== "leaf" || !Array.isArray(value.tabs)) return false;
  const tabsValid = value.tabs.every((tab: any) => tab?.kind === "chat" && typeof tab.thread === "string");
  const activeValid = Number.isInteger(value.active) && value.active >= 0 && value.active < value.tabs.length;
  return tabsValid && activeValid;
}

export function parseLayout(text: string | null): Layout {
  try {
    const saved = JSON.parse(text ?? "null");
    if (!isPane(saved?.root)) return EMPTY_LAYOUT;
    const ids = leaves(saved.root).map((leaf) => leaf.id);
    const first = ids[0]!;
    const main = ids.includes(saved.main) ? saved.main : first;
    const focused = ids.includes(saved.focused) ? saved.focused : first;
    return { root: saved.root, main, focused };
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
