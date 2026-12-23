// The pane layout is a tree: a leaf holds tabs, a split holds two panes. Every
// change is a pure function from one layout to the next, so the UI can't leave
// the tree half-changed. A chat or a terminal is open in at most one tab, so
// tabs are found by their key.

export type Item = { kind: "chat"; thread: string } | { kind: "terminal"; id: string; folder: string };

// A chat's key is its thread, so nothing that finds chats by thread changed.
export function itemKey(item: Item): string {
  return item.kind === "chat" ? item.thread : `terminal:${item.id}`;
}

// The folder's last part, which names a terminal's tab until the program sets a title.
export function terminalName(folder: string): string {
  return folder.split("/").filter(Boolean).at(-1) ?? folder;
}
// A minimized leaf keeps its place in its split but shows only as a thin bar.
export type Leaf = { type: "leaf"; id: string; tabs: Item[]; active: number; minimized?: boolean };
// "row" puts the two panes side by side, "column" one above the other, as in
// CSS flex-direction. ratio is the first pane's share of the space.
export type Split = { type: "split"; id: string; direction: "row" | "column"; ratio: number; first: Pane; second: Pane };
export type Pane = Leaf | Split;
// main is the leaf that new chats open in; focused is the leaf last clicked.
export type Layout = { root: Pane | null; main: string; focused: string };
export type Edge = "left" | "right" | "top" | "bottom" | "middle";

export const EMPTY_LAYOUT: Layout = { root: null, main: "", focused: "" };

function newLeaf(item: Item): Leaf {
  return { type: "leaf", id: crypto.randomUUID(), tabs: [item], active: 0 };
}

export function leaves(pane: Pane | null): Leaf[] {
  if (!pane) return [];
  if (pane.type === "leaf") return [pane];
  return [...leaves(pane.first), ...leaves(pane.second)];
}

function leafWith(layout: Layout, key: string): Leaf | undefined {
  return leaves(layout.root).find((leaf) => leaf.tabs.some((tab) => itemKey(tab) === key));
}

export function activeItem(layout: Layout): Item | null {
  const leaf = leaves(layout.root).find((each) => each.id === layout.focused);
  return leaf?.tabs[leaf.active] ?? null;
}

export function activeKey(layout: Layout): string | null {
  const item = activeItem(layout);
  return item ? itemKey(item) : null;
}

// The chat the focused pane shows; null when it shows a terminal.
export function activeThread(layout: Layout): string | null {
  const item = activeItem(layout);
  return item?.kind === "chat" ? item.thread : null;
}

function replace(pane: Pane, id: string, change: (pane: Pane) => Pane): Pane {
  if (pane.id === id) return change(pane);
  if (pane.type === "leaf") return pane;
  return { ...pane, first: replace(pane.first, id, change), second: replace(pane.second, id, change) };
}

// A pane that is shown or given a tab opens, so the tab shows. One that is
// already open is left as it was, with no minimized field.
function opened(leaf: Leaf): Leaf {
  return leaf.minimized ? { ...leaf, minimized: false } : leaf;
}

function addTab(leaf: Leaf, item: Item): Leaf {
  return { ...opened(leaf), tabs: [...leaf.tabs, item], active: leaf.tabs.length };
}

function splitOff(old: Pane, added: Leaf, edge: Edge, ratio = 0.5): Split {
  const direction = edge === "left" || edge === "right" ? "row" : "column";
  const addedFirst = edge === "left" || edge === "top";
  const [first, second] = addedFirst ? [added, old] : [old, added];
  return { type: "split", id: crypto.randomUUID(), direction, ratio, first, second };
}

// A pane whose last tab goes is removed, and its split gives its place to the other pane.
function removeTab(pane: Pane | null, key: string): Pane | null {
  if (!pane) return null;
  if (pane.type === "split") {
    const first = removeTab(pane.first, key);
    const second = removeTab(pane.second, key);
    if (!first || !second) return first ?? second;
    return { ...pane, first, second };
  }
  const at = pane.tabs.findIndex((tab) => itemKey(tab) === key);
  if (at === -1) return pane;
  const tabs = pane.tabs.filter((_, index) => index !== at);
  if (tabs.length === 0) return null;
  const shiftsLeft = at < pane.active || pane.active === tabs.length;
  return { ...pane, tabs, active: shiftsLeft ? pane.active - 1 : pane.active };
}

// When the main or focused pane is gone, the first pane left takes its role.
// Focus never rests on a minimized pane but goes to the first open one; with
// none open, the pane it would have rested on opens again.
export function settle(root: Pane | null, main: string, focused: string): Layout {
  const all = leaves(root);
  const ids = all.map((leaf) => leaf.id);
  const first = ids[0] ?? "";
  const firstOpen = all.find((leaf) => !leaf.minimized)?.id;
  const focusedLeaf = all.find((leaf) => leaf.id === focused);
  const canFocus = focusedLeaf !== undefined && !focusedLeaf.minimized;
  const settled = { root, main: ids.includes(main) ? main : first, focused: canFocus ? focused : (firstOpen ?? first) };
  return firstOpen ? settled : restorePane(settled, settled.focused);
}

// A minimized pane can't take focus: it has to be restored first.
export function focusPane(layout: Layout, id: string): Layout {
  const leaf = leaves(layout.root).find((each) => each.id === id);
  if (!leaf || leaf.minimized || layout.focused === id) return layout;
  return { ...layout, focused: id };
}

export function restorePane(layout: Layout, id: string): Layout {
  const leaf = leaves(layout.root).find((each) => each.id === id);
  if (!leaf || !layout.root) return layout;
  return { ...layout, root: replace(layout.root, id, () => opened(leaf)), focused: id };
}

// The last open pane can't be minimized, so something always shows. Focus
// leaves a minimized pane for its neighbour if that is open, or the first open pane.
export function minimizePane(layout: Layout, id: string): Layout {
  const open = leaves(layout.root).filter((leaf) => !leaf.minimized);
  const isOpen = open.some((leaf) => leaf.id === id);
  if (!isOpen || open.length === 1) return layout;
  const root = replace(layout.root!, id, (leaf) => ({ ...(leaf as Leaf), minimized: true }));
  if (layout.focused !== id) return { ...layout, root };
  const neighbour = neighbourOf(layout.root!, id);
  const next = open.find((leaf) => leaf.id === neighbour) ?? open.find((leaf) => leaf.id !== id)!;
  return { ...layout, root, focused: next.id };
}

export function restoreAll(layout: Layout): Layout {
  const minimized = leaves(layout.root).filter((leaf) => leaf.minimized);
  if (minimized.length === 0 || !layout.root) return layout;
  const root = minimized.reduce((pane, leaf) => replace(pane, leaf.id, () => opened(leaf)), layout.root);
  return { ...layout, root };
}

// The functions below that take a key find a tab by `itemKey`: a chat's thread, or `terminal:<id>`.
export function selectThread(layout: Layout, key: string): Layout {
  const holder = leafWith(layout, key);
  if (!holder || !layout.root) return layout;
  const active = holder.tabs.findIndex((tab) => itemKey(tab) === key);
  const root = replace(layout.root, holder.id, () => ({ ...opened(holder), active }));
  return { ...layout, root, focused: holder.id };
}

// Every plain open of a chat comes here, so a chat has one tab. A thread
// that's already open gets focus. A chat open on another of its branches is
// shown on this one in that tab, the focused pane's if it has one. Otherwise
// it opens as a new tab in the main pane, so it never replaces the tab you're
// working in. chatOf names a thread's chat; by default each is its own.
export function openThread(layout: Layout, thread: string, chatOf: (thread: string) => string = (each) => each): Layout {
  if (leafWith(layout, thread)) return selectThread(layout, thread);
  const chat = chatOf(thread);
  const isSameChat = (tab: Item) => tab.kind === "chat" && chatOf(tab.thread) === chat;
  const holders = leaves(layout.root).filter((leaf) => leaf.tabs.some(isSameChat));
  const holder = holders.find((leaf) => leaf.id === layout.focused) ?? holders[0];
  if (holder) return switchThread(layout, holder.id, itemKey(holder.tabs.find(isSameChat)!), thread);
  const item: Item = { kind: "chat", thread };
  if (!layout.root) {
    const leaf = newLeaf(item);
    return { root: leaf, main: leaf.id, focused: leaf.id };
  }
  const root = replace(layout.root, layout.main, (main) => addTab(main as Leaf, item));
  return { ...layout, root, focused: layout.main };
}

// A thread opened before desk knew its chat, as the URL's is on a page load
// before the first replay, may have a tab of its own beside its chat's tab.
// Once the chat is known, it is shown in that tab instead.
export function joinChatTab(layout: Layout, thread: string, chatOf: (thread: string) => string): Layout {
  const tabs = leaves(layout.root).flatMap((leaf) => leaf.tabs);
  const isOpen = tabs.some((tab) => itemKey(tab) === thread);
  const chat = chatOf(thread);
  const hasChatTab = tabs.some((tab) => tab.kind === "chat" && tab.thread !== thread && chatOf(tab.thread) === chat);
  if (!isOpen || !hasChatTab) return layout;
  return openThread(closeThread(layout, thread), thread, chatOf);
}

// Shows `to` in the tab that held `from`, in place and selected, so jumping
// between a chat's branches doesn't pile up tabs. A thread that's already open gets focus.
export function switchThread(layout: Layout, leaf: string, from: string, to: string): Layout {
  if (leafWith(layout, to)) return selectThread(layout, to);
  const target = leaves(layout.root).find((each) => each.id === leaf);
  const at = target?.tabs.findIndex((tab) => itemKey(tab) === from) ?? -1;
  if (!target || at === -1) return openThread(layout, to);
  const tabs = target.tabs.map((tab, index): Item => (index === at ? { kind: "chat", thread: to } : tab));
  return { ...layout, root: replace(layout.root!, leaf, () => ({ ...opened(target), tabs, active: at })), focused: leaf };
}

// Opens a chat in a new pane to the right of the focused one. A chat that's
// already open and shares its pane leaves it for a new pane on its right; a
// pane's only tab has nothing to split from, so it's only selected.
export function openBeside(layout: Layout, thread: string): Layout {
  const holder = leafWith(layout, thread);
  if (holder && holder.tabs.length > 1) return moveThread(layout, thread, holder.id, "right");
  if (!layout.root || holder) return openThread(layout, thread);
  const leaf = newLeaf({ kind: "chat", thread });
  const root = replace(layout.root, layout.focused, (old) => splitOff(old, leaf, "right"));
  return { ...layout, root, focused: leaf.id };
}

// A terminal opens below the focused pane, or as a tab when that pane already
// shows a terminal. One that is already open gets focus.
export function openTerminal(layout: Layout, id: string, folder: string): Layout {
  const item: Item = { kind: "terminal", id, folder };
  const key = itemKey(item);
  if (leafWith(layout, key)) return selectThread(layout, key);
  if (!layout.root) {
    const leaf = newLeaf(item);
    return { root: leaf, main: leaf.id, focused: leaf.id };
  }
  const focused = leaves(layout.root).find((leaf) => leaf.id === layout.focused)!;
  if (focused.tabs[focused.active]?.kind === "terminal") {
    return { ...layout, root: replace(layout.root, focused.id, (leaf) => addTab(leaf as Leaf, item)) };
  }
  const leaf = newLeaf(item);
  const root = replace(layout.root, focused.id, (old) => splitOff(old, leaf, "bottom", 0.65));
  return { ...layout, root, focused: leaf.id };
}

// Moves a tab into a pane's tabs ("middle"), or into a new pane split off one of its edges.
export function moveThread(layout: Layout, key: string, target: string, edge: Edge): Layout {
  const source = leafWith(layout, key);
  const targetLeaf = leaves(layout.root).find((leaf) => leaf.id === target);
  if (!source || !targetLeaf) return layout;
  const isOwnPane = source.id === target;
  if (isOwnPane && edge === "middle") return selectThread(layout, key);
  if (isOwnPane && source.tabs.length === 1) return movePane(layout, source, edge);

  const rest = removeTab(layout.root, key);
  if (!rest) return layout;
  const item = source.tabs.find((tab) => itemKey(tab) === key)!;
  if (edge === "middle") return settle(replace(rest, target, (leaf) => addTab(leaf as Leaf, item)), layout.main, target);
  const leaf = newLeaf(item);
  return settle(replace(rest, target, (old) => splitOff(old, leaf, edge)), layout.main, leaf.id);
}

function parentOf(pane: Pane, id: string): Split | null {
  if (pane.type === "leaf") return null;
  if (pane.first.id === id || pane.second.id === id) return pane;
  return parentOf(pane.first, id) ?? parentOf(pane.second, id);
}

// A pane's only tab dropped on that pane's own edge: the pane leaves its split,
// and the pane that took its place splits on that edge to take it back. It
// keeps its share of the space, so a terminal below a chat at a third of the
// height sits beside it at a third of the width. With no other pane, nothing moves.
function movePane(layout: Layout, moved: Leaf, edge: Edge): Layout {
  const parent = layout.root ? parentOf(layout.root, moved.id) : null;
  if (!parent) return selectThread(layout, itemKey(moved.tabs[0]!));
  const wasFirst = parent.first.id === moved.id;
  const sibling = wasFirst ? parent.second : parent.first;
  const share = wasFirst ? parent.ratio : 1 - parent.ratio;
  const addedFirst = edge === "left" || edge === "top";
  const rest = replace(layout.root!, parent.id, () => sibling);
  const root = replace(rest, sibling.id, (old) => splitOff(old, opened(moved), edge, addedFirst ? share : 1 - share));
  return settle(root, layout.main, moved.id);
}

// A chat dragged in from the sidebar lands like a dragged tab: in a pane's tabs
// ("middle") or in a new pane split off one of its edges. A chat that is already
// open moves there instead, so it never has two tabs.
export function openAt(layout: Layout, thread: string, target: string, edge: Edge): Layout {
  if (leafWith(layout, thread)) return moveThread(layout, thread, target, edge);
  const targetLeaf = leaves(layout.root).find((leaf) => leaf.id === target);
  if (!targetLeaf) return openThread(layout, thread);
  const item: Item = { kind: "chat", thread };
  if (edge === "middle") return settle(replace(layout.root!, target, (leaf) => addTab(leaf as Leaf, item)), layout.main, target);
  const leaf = newLeaf(item);
  return settle(replace(layout.root!, target, (old) => splitOff(old, leaf, edge)), layout.main, leaf.id);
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
export function closeThread(layout: Layout, key: string): Layout {
  const root = removeTab(layout.root, key);
  const focusedStays = leaves(root).some((leaf) => leaf.id === layout.focused);
  if (focusedStays || !layout.root) return settle(root, layout.main, layout.focused);
  return settle(root, layout.main, neighbourOf(layout.root, layout.focused) ?? "");
}

export function resize(layout: Layout, split: string, ratio: number): Layout {
  if (!layout.root) return layout;
  const clamped = Math.min(0.9, Math.max(0.1, ratio));
  return { ...layout, root: replace(layout.root, split, (pane) => ({ ...pane, ratio: clamped }) as Split) };
}

// Only chats are checked: a terminal outlives desk's memory of it, and its tab
// stays so Restart can start it again in its folder.
export function dropMissing(layout: Layout, known: Set<string>): Layout {
  const tabs = leaves(layout.root).flatMap((leaf) => leaf.tabs);
  const missing = tabs.filter((tab) => tab.kind === "chat" && !known.has(tab.thread));
  if (missing.length === 0) return layout;
  const root = missing.reduce<Pane | null>((pane, tab) => removeTab(pane, itemKey(tab)), layout.root);
  return settle(root, layout.main, layout.focused);
}

export function cycleTab(layout: Layout): Layout {
  const leaf = leaves(layout.root).find((each) => each.id === layout.focused);
  if (!leaf || !layout.root) return layout;
  const active = (leaf.active + 1) % leaf.tabs.length;
  return { ...layout, root: replace(layout.root, leaf.id, () => ({ ...leaf, active })) };
}

// Panes are numbered in reading order, from 0. Focusing a minimized one restores it.
export function focusNth(layout: Layout, index: number): Layout {
  const leaf = leaves(layout.root)[index];
  if (!leaf) return layout;
  return leaf.minimized ? restorePane(layout, leaf.id) : focusPane(layout, leaf.id);
}

// Narrow screens show every tab in one pane, under the focused pane's id so
// tab actions still find it. The tree itself is kept for wider windows.
export function collapsed(layout: Layout): Leaf | null {
  const all = leaves(layout.root);
  const focused = all.find((leaf) => leaf.id === layout.focused);
  if (!focused) return null;
  const tabs = all.flatMap((leaf) => leaf.tabs);
  const shown = itemKey(focused.tabs[focused.active]!);
  return { ...focused, tabs, active: tabs.findIndex((tab) => itemKey(tab) === shown) };
}

// A place on screen: percent of the whole pane area plus pixels, because a
// minimized pane's bar is as thick at any window size.
export type Length = { pct: number; px: number };
export type Box = { left: Length; top: Length; width: Length; height: Length };
const ZERO: Length = { pct: 0, px: 0 };
const FULL: Length = { pct: 100, px: 0 };
const WHOLE: Box = { left: ZERO, top: ZERO, width: FULL, height: FULL };
export const BAR_PX = 28;

// A pane is a bar when every leaf in it is minimized.
export function isBar(pane: Pane): boolean {
  return leaves(pane).every((leaf) => leaf.minimized === true);
}

// How many bars a minimized pane lines up along a direction: bars side by
// side along it add up, bars stacked across it share one thickness.
function barsAlong(pane: Pane, direction: Split["direction"]): number {
  if (pane.type === "leaf") return 1;
  const first = barsAlong(pane.first, direction);
  const second = barsAlong(pane.second, direction);
  return pane.direction === direction ? first + second : Math.max(first, second);
}

// Cuts a stretch from start in two; each side brings its count of bars, or 0
// when it is open. A bar side beside an open one gets its bars' thickness and
// the open side the rest. Two bar sides share by their counts, so every bar
// is as thick; two open sides share by the ratio.
function cut(start: Length, size: Length, ratio: number, firstBars: number, secondBars: number): [Length, Length, Length, Length] {
  const firstIsBar = firstBars > 0;
  const secondIsBar = secondBars > 0;
  const bothBars = firstIsBar && secondIsBar;
  const [part, whole] = bothBars ? [firstBars, firstBars + secondBars] : [ratio, 1];
  let first: Length = { pct: (size.pct * part) / whole, px: (size.px * part) / whole };
  if (firstIsBar && !secondIsBar) first = { pct: 0, px: BAR_PX * firstBars };
  if (secondIsBar && !firstIsBar) first = { pct: size.pct, px: size.px - BAR_PX * secondBars };
  const second = { pct: size.pct - first.pct, px: size.px - first.px };
  return [start, first, { pct: start.pct + first.pct, px: start.px + first.px }, second];
}

function divide(box: Box, split: Split): [Box, Box] {
  const barsOf = (pane: Pane) => (isBar(pane) ? barsAlong(pane, split.direction) : 0);
  const bars = [barsOf(split.first), barsOf(split.second)] as const;
  if (split.direction === "row") {
    const [left1, width1, left2, width2] = cut(box.left, box.width, split.ratio, ...bars);
    return [{ ...box, left: left1, width: width1 }, { ...box, left: left2, width: width2 }];
  }
  const [top1, height1, top2, height2] = cut(box.top, box.height, split.ratio, ...bars);
  return [{ ...box, top: top1, height: height1 }, { ...box, top: top2, height: height2 }];
}

// Where every pane and split sits, so the shell can draw the panes as one flat
// list rather than nesting them the way the tree does. Only a split with an
// open pane on both sides can be resized, so only it is listed for a divider.
export function arrange(pane: Pane | null, box = WHOLE): { leaves: [Leaf, Box][]; splits: [Split, Box][] } {
  if (!pane) return { leaves: [], splits: [] };
  if (pane.type === "leaf") return { leaves: [[pane, box]], splits: [] };
  const [firstBox, secondBox] = divide(box, pane);
  const first = arrange(pane.first, firstBox);
  const second = arrange(pane.second, secondBox);
  const resizable = !isBar(pane.first) && !isBar(pane.second);
  const own: [Split, Box][] = resizable ? [[pane, box]] : [];
  return { leaves: [...first.leaves, ...second.leaves], splits: [...own, ...first.splits, ...second.splits] };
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
