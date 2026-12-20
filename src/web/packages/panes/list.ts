// On a phone the open tabs show as one scrolling list of rows
// (docs/spec/mobile.md). The list is a view of the pane layout, not a second
// layout: its rows come from the tree, and what it adds (which rows are
// expanded, the one maximized, the last reply seen in each) is its own state,
// kept beside the layout and never in it. Every change is a pure function.
import { itemKey, leaves, type Item, type Layout } from "./layout.ts";

export type Row = { key: string; item: Item; leaf: string };

// expanded is in the order rows were expanded, the oldest first. seen holds,
// by row, the id of the last execution.ended the owner saw there.
export type ListState = { expanded: string[]; maximized: string | null; seen: Record<string, string> };

export const EMPTY_LIST: ListState = { expanded: [], maximized: null, seen: {} };

// Each expanded row is a mounted chat, and isolation.md's page budget was
// measured with 6 panes, so 3 leaves room on a phone.
export const MAX_EXPANDED = 3;

const KEY = "desk.list";

// Every pane's tabs in reading order, top-left to bottom-right, then tab
// order: the order collapsed() shows them in. Minimized panes' tabs are rows too.
export function rows(layout: Layout): Row[] {
  return leaves(layout.root).flatMap((leaf) => leaf.tabs.map((item) => ({ key: itemKey(item), item, leaf: leaf.id })));
}

// Expanding a fourth row folds the one expanded longest ago, but never the
// maximized one: a maximized row that isn't expanded has no chat to show.
export function expand(list: ListState, key: string): ListState {
  if (list.expanded.includes(key)) return list;
  const grown = [...list.expanded, key];
  if (grown.length <= MAX_EXPANDED) return { ...list, expanded: grown };
  const oldest = grown.find((each) => each !== list.maximized);
  return { ...list, expanded: grown.filter((each) => each !== oldest) };
}

export function fold(list: ListState, key: string): ListState {
  if (!list.expanded.includes(key)) return list;
  return { ...list, expanded: list.expanded.filter((each) => each !== key) };
}

// At most one row fills the screen; null goes back to the list.
export function maximize(list: ListState, key: string | null): ListState {
  if (list.maximized === key) return list;
  return { ...list, maximized: key };
}

export function markSeen(list: ListState, key: string, ended: string): ListState {
  if (list.seen[key] === ended) return list;
  return { ...list, seen: { ...list.seen, [key]: ended } };
}

// A closed tab's row is gone, and so is everything the list kept for it.
export function dropGone(list: ListState, layout: Layout): ListState {
  const open = new Set(rows(layout).map((row) => row.key));
  const expanded = list.expanded.filter((key) => open.has(key));
  const maximizedGone = list.maximized !== null && !open.has(list.maximized);
  const seenKeys = Object.keys(list.seen);
  const seenGone = seenKeys.some((key) => !open.has(key));
  const nothingGone = expanded.length === list.expanded.length && !maximizedGone && !seenGone;
  if (nothingGone) return list;
  const seen = Object.fromEntries(seenKeys.filter((key) => open.has(key)).map((key) => [key, list.seen[key]!]));
  return { expanded, maximized: maximizedGone ? null : list.maximized, seen };
}

// What's read back is checked, as the layout is: an old or hand-edited value
// starts the list empty rather than breaking the page.
export function parseList(text: string | null): ListState {
  try {
    const saved = JSON.parse(text ?? "null");
    const expandedValid = Array.isArray(saved?.expanded) && saved.expanded.every((key: unknown) => typeof key === "string");
    const maximizedValid = saved?.maximized === null || typeof saved?.maximized === "string";
    const isObject = typeof saved?.seen === "object" && saved.seen !== null && !Array.isArray(saved.seen);
    const seenValid = isObject && Object.values(saved.seen).every((id) => typeof id === "string");
    if (!expandedValid || !maximizedValid || !seenValid) return EMPTY_LIST;
    return { expanded: saved.expanded.slice(-MAX_EXPANDED), maximized: saved.maximized, seen: saved.seen };
  } catch {
    return EMPTY_LIST;
  }
}

// Tests render without a browser, where there is no localStorage.
export function loadList(): ListState {
  if (typeof localStorage === "undefined") return EMPTY_LIST;
  return parseList(localStorage.getItem(KEY));
}

export function saveList(list: ListState): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(KEY, JSON.stringify(list));
}
