// The pane layout is a tree: a leaf holds tabs, a split holds two panes. Every
// change is a pure function from one layout to the next, so the UI can't leave
// the tree half-changed. A chat is open in at most one tab, so tabs are found
// by their thread.

export type Item = { kind: "chat"; thread: string };
export type Leaf = { type: "leaf"; id: string; tabs: Item[]; active: number };
// "row" puts the two panes side by side, "column" one above the other, as in
// CSS flex-direction. ratio is the first pane's share of the space.
export type Split = { type: "split"; id: string; direction: "row" | "column"; ratio: number; first: Pane; second: Pane };
export type Pane = Leaf | Split;
// main is the leaf that new chats open in; focused is the leaf last clicked.
export type Layout = { root: Pane | null; main: string; focused: string };
export type Edge = "left" | "right" | "top" | "bottom" | "middle";

export const EMPTY_LAYOUT: Layout = { root: null, main: "", focused: "" };

function newLeaf(thread: string): Leaf {
  return { type: "leaf", id: crypto.randomUUID(), tabs: [{ kind: "chat", thread }], active: 0 };
}

export function leaves(pane: Pane | null): Leaf[] {
  if (!pane) return [];
  if (pane.type === "leaf") return [pane];
  return [...leaves(pane.first), ...leaves(pane.second)];
}

function leafWith(layout: Layout, thread: string): Leaf | undefined {
  return leaves(layout.root).find((leaf) => leaf.tabs.some((tab) => tab.thread === thread));
}

export function activeThread(layout: Layout): string | null {
  const leaf = leaves(layout.root).find((each) => each.id === layout.focused);
  return leaf?.tabs[leaf.active]?.thread ?? null;
}

function replace(pane: Pane, id: string, change: (pane: Pane) => Pane): Pane {
  if (pane.id === id) return change(pane);
  if (pane.type === "leaf") return pane;
  return { ...pane, first: replace(pane.first, id, change), second: replace(pane.second, id, change) };
}

function addTab(leaf: Leaf, thread: string): Leaf {
  return { ...leaf, tabs: [...leaf.tabs, { kind: "chat", thread }], active: leaf.tabs.length };
}

function splitOff(old: Pane, added: Leaf, edge: Edge): Split {
  const direction = edge === "left" || edge === "right" ? "row" : "column";
  const addedFirst = edge === "left" || edge === "top";
  const [first, second] = addedFirst ? [added, old] : [old, added];
  return { type: "split", id: crypto.randomUUID(), direction, ratio: 0.5, first, second };
}

// A pane whose last tab goes is removed, and its split gives its place to the other pane.
function removeTab(pane: Pane | null, thread: string): Pane | null {
  if (!pane) return null;
  if (pane.type === "split") {
    const first = removeTab(pane.first, thread);
    const second = removeTab(pane.second, thread);
    if (!first || !second) return first ?? second;
    return { ...pane, first, second };
  }
  const at = pane.tabs.findIndex((tab) => tab.thread === thread);
  if (at === -1) return pane;
  const tabs = pane.tabs.filter((_, index) => index !== at);
  if (tabs.length === 0) return null;
  const shiftsLeft = at < pane.active || pane.active === tabs.length;
  return { ...pane, tabs, active: shiftsLeft ? pane.active - 1 : pane.active };
}

// When the main or focused pane is gone, the first pane left takes its role.
function settle(root: Pane | null, main: string, focused: string): Layout {
  const ids = leaves(root).map((leaf) => leaf.id);
  const first = ids[0] ?? "";
  return { root, main: ids.includes(main) ? main : first, focused: ids.includes(focused) ? focused : first };
}

export function focusPane(layout: Layout, id: string): Layout {
  const exists = leaves(layout.root).some((leaf) => leaf.id === id);
  if (!exists || layout.focused === id) return layout;
  return { ...layout, focused: id };
}

export function selectThread(layout: Layout, thread: string): Layout {
  const holder = leafWith(layout, thread);
  if (!holder || !layout.root) return layout;
  const active = holder.tabs.findIndex((tab) => tab.thread === thread);
  const root = replace(layout.root, holder.id, () => ({ ...holder, active }));
  return { ...layout, root, focused: holder.id };
}

// A chat that's already open gets focus; otherwise it opens as a new tab in the
// main pane, so it never replaces the tab you're working in.
export function openThread(layout: Layout, thread: string): Layout {
  if (leafWith(layout, thread)) return selectThread(layout, thread);
  if (!layout.root) {
    const leaf = newLeaf(thread);
    return { root: leaf, main: leaf.id, focused: leaf.id };
  }
  const root = replace(layout.root, layout.main, (main) => addTab(main as Leaf, thread));
  return { ...layout, root, focused: layout.main };
}

// Shows `to` in the tab that held `from`, in place, so jumping between a
// chat's branches doesn't pile up tabs. A thread that's already open gets focus.
export function switchThread(layout: Layout, leaf: string, from: string, to: string): Layout {
  if (leafWith(layout, to)) return selectThread(layout, to);
  const target = leaves(layout.root).find((each) => each.id === leaf);
  const at = target?.tabs.findIndex((tab) => tab.thread === from) ?? -1;
  if (!target || at === -1) return openThread(layout, to);
  const tabs = target.tabs.map((tab, index): Item => (index === at ? { kind: "chat", thread: to } : tab));
  return { ...layout, root: replace(layout.root!, leaf, () => ({ ...target, tabs })), focused: leaf };
}

// Opens a chat in a new pane to the right of the focused one. A chat that's
// already open and shares its pane leaves it for a new pane on its right; a
// pane's only tab has nothing to split from, so it's only selected.
export function openBeside(layout: Layout, thread: string): Layout {
  const holder = leafWith(layout, thread);
  if (holder && holder.tabs.length > 1) return moveThread(layout, thread, holder.id, "right");
  if (!layout.root || holder) return openThread(layout, thread);
  const leaf = newLeaf(thread);
  const root = replace(layout.root, layout.focused, (old) => splitOff(old, leaf, "right"));
  return { ...layout, root, focused: leaf.id };
}

// Moves a tab into a pane's tabs ("middle"), or into a new pane split off one of its edges.
export function moveThread(layout: Layout, thread: string, target: string, edge: Edge): Layout {
  const source = leafWith(layout, thread);
  const targetLeaf = leaves(layout.root).find((leaf) => leaf.id === target);
  if (!source || !targetLeaf) return layout;
  const staysPut = source.id === target && (edge === "middle" || source.tabs.length === 1);
  if (staysPut) return selectThread(layout, thread);

  const rest = removeTab(layout.root, thread);
  if (!rest) return layout;
  if (edge === "middle") return settle(replace(rest, target, (leaf) => addTab(leaf as Leaf, thread)), layout.main, target);
  const leaf = newLeaf(thread);
  return settle(replace(rest, target, (old) => splitOff(old, leaf, edge)), layout.main, leaf.id);
}

// A closed pane's place goes to the other side of its split. Of that side's
// panes, the first one (top-left) or the last one (bottom-right) is at the
// corner beside the closed pane, so it borders it.
function neighbourOf(pane: Pane, id: string): string | null {
  if (pane.type === "leaf") return null;
  if (pane.first.id === id) return leaves(pane.second)[0]!.id;
  if (pane.second.id === id) return leaves(pane.first).at(-1)!.id;
  return neighbourOf(pane.first, id) ?? neighbourOf(pane.second, id);
}

// When the focused pane goes with its last tab, focus moves to a neighbour.
export function closeThread(layout: Layout, thread: string): Layout {
  const root = removeTab(layout.root, thread);
  const focusedStays = leaves(root).some((leaf) => leaf.id === layout.focused);
  if (focusedStays || !layout.root) return settle(root, layout.main, layout.focused);
  return settle(root, layout.main, neighbourOf(layout.root, layout.focused) ?? "");
}

export function resize(layout: Layout, split: string, ratio: number): Layout {
  if (!layout.root) return layout;
  const clamped = Math.min(0.9, Math.max(0.1, ratio));
  return { ...layout, root: replace(layout.root, split, (pane) => ({ ...pane, ratio: clamped }) as Split) };
}

export function dropMissing(layout: Layout, known: Set<string>): Layout {
  const missing = leaves(layout.root).flatMap((leaf) => leaf.tabs.filter((tab) => !known.has(tab.thread)));
  if (missing.length === 0) return layout;
  const root = missing.reduce<Pane | null>((pane, tab) => removeTab(pane, tab.thread), layout.root);
  return settle(root, layout.main, layout.focused);
}

export function cycleTab(layout: Layout): Layout {
  const leaf = leaves(layout.root).find((each) => each.id === layout.focused);
  if (!leaf || !layout.root) return layout;
  const active = (leaf.active + 1) % leaf.tabs.length;
  return { ...layout, root: replace(layout.root, leaf.id, () => ({ ...leaf, active })) };
}

// Panes are numbered in reading order, from 0.
export function focusNth(layout: Layout, index: number): Layout {
  const leaf = leaves(layout.root)[index];
  return leaf ? focusPane(layout, leaf.id) : layout;
}

// Narrow screens show every tab in one pane, under the focused pane's id so
// tab actions still find it. The tree itself is kept for wider windows.
export function collapsed(layout: Layout): Leaf | null {
  const all = leaves(layout.root);
  const focused = all.find((leaf) => leaf.id === layout.focused);
  if (!focused) return null;
  const tabs = all.flatMap((leaf) => leaf.tabs);
  const shown = focused.tabs[focused.active]!.thread;
  return { ...focused, tabs, active: tabs.findIndex((tab) => tab.thread === shown) };
}

// A place on screen, in percent of the whole pane area.
export type Box = { left: number; top: number; width: number; height: number };
const WHOLE: Box = { left: 0, top: 0, width: 100, height: 100 };

function divide(box: Box, split: Split): [Box, Box] {
  if (split.direction === "row") {
    const width = box.width * split.ratio;
    return [{ ...box, width }, { ...box, left: box.left + width, width: box.width - width }];
  }
  const height = box.height * split.ratio;
  return [{ ...box, height }, { ...box, top: box.top + height, height: box.height - height }];
}

// Where every pane and split sits, so the shell can draw the panes as one flat
// list rather than nesting them the way the tree does.
export function arrange(pane: Pane | null, box = WHOLE): { leaves: [Leaf, Box][]; splits: [Split, Box][] } {
  if (!pane) return { leaves: [], splits: [] };
  if (pane.type === "leaf") return { leaves: [[pane, box]], splits: [] };
  const [firstBox, secondBox] = divide(box, pane);
  const first = arrange(pane.first, firstBox);
  const second = arrange(pane.second, secondBox);
  return { leaves: [...first.leaves, ...second.leaves], splits: [[pane, box], ...first.splits, ...second.splits] };
}

// Where a tab dropped at (x, y) goes: the nearest edge when within a quarter
// of the pane from it, otherwise the middle.
export function edgeAt(x: number, y: number, box: { left: number; top: number; width: number; height: number }): Edge {
  const fromLeft = (x - box.left) / box.width;
  const fromTop = (y - box.top) / box.height;
  const distances: [Edge, number][] = [["left", fromLeft], ["right", 1 - fromLeft], ["top", fromTop], ["bottom", 1 - fromTop]];
  const [edge, distance] = distances.reduce((nearest, each) => (each[1] < nearest[1] ? each : nearest));
  return distance < 0.25 ? edge : "middle";
}
