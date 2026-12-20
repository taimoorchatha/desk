// The rows of one menu, from the items packages contribute and what was
// right-clicked. Pure: the registry is passed in, so the same inputs always
// give the same menu. A broken contribution drops out alone (principle 2).
import { IS_MAC } from "../../keys.ts";
import type { CommandContext, Keybinding } from "../../slots.tsx";
import { GROUPS, type MenuContext, type MenuItem, type Picked } from "./item.ts";

export type Shortcut = { text: string; aria: string };
export type ItemRow = { kind: "item"; item: MenuItem; ctx: MenuContext; title: string; disabled: string | null; shortcut: Shortcut | null; children: Row[] };
export type Row = ItemRow | { kind: "separator" };

// commands: the ids of the commands that are on, so an item whose command's
// package is off is hidden instead of broken.
export type Registry = { items: MenuItem[]; commands: Set<string>; bindings: Keybinding[] };

const SEPARATOR: Row = { kind: "separator" };

// base.thread is the URL's thread. A selection's or a link's own items come
// first, then the items of the message around it, as browsers list page items
// after link items.
export function buildMenu(picked: Picked, base: CommandContext, registry: Registry, isMac = IS_MAC): Row[] {
  const items = withoutDuplicates(registry.items);
  const own = rowsFor(picked, base, items, registry, isMac);
  if (!picked.within) return own;
  const around = rowsFor(picked.within, base, items, registry, isMac);
  if (own.length === 0) return around;
  if (around.length === 0) return own;
  return [...own, SEPARATOR, ...around];
}

function rowsFor(picked: Picked, base: CommandContext, items: MenuItem[], registry: Registry, isMac: boolean): Row[] {
  const ctx: MenuContext = { ...base, thread: threadOf(picked, base.thread), picked };
  const forTarget = items.filter((item) => item.on === picked.target.kind);
  const top = forTarget.filter((item) => item.under === undefined);
  // A key acts on the open chat, so beside another chat's item it would do something else.
  const named = "thread" in picked.target ? picked.target.thread : base.thread;
  const keysApply = named === base.thread;
  return level(top, { forTarget, ctx, registry, keysApply, isMac });
}

type Level = { forTarget: MenuItem[]; ctx: MenuContext; registry: Registry; keysApply: boolean; isMac: boolean };

function level(here: MenuItem[], at: Level): Row[] {
  const rows: ItemRow[] = [];
  for (const item of here) {
    const row = rowOf(item, at);
    if (row) rows.push(row);
  }
  return grouped(rows);
}

// An item under a submenu that doesn't exist is never reached from the top, so it stays hidden.
function rowOf(item: MenuItem, at: Level): ItemRow | null {
  const actions = [item.command, item.run, item.submenu].filter((each) => each !== undefined);
  if (actions.length !== 1) {
    console.error(`context.menu: ${item.id} needs exactly one of command, run or submenu`);
    return null;
  }
  if (item.command && !at.registry.commands.has(item.command)) return null;
  try {
    if (item.hidden?.(at.ctx)) return null;
    const title = typeof item.title === "function" ? item.title(at.ctx) : item.title;
    const disabled = item.disabled?.(at.ctx) ?? null;
    const children = item.submenu ? level(at.forTarget.filter((each) => each.under === item.id), at) : [];
    if (item.submenu && children.length === 0) return null;
    const binding = item.command ? at.registry.bindings.find((each) => each.command === item.command) : undefined;
    const shortcut = binding && at.keysApply ? shortcutText(binding.keys, at.isMac) : null;
    return { kind: "item", item, ctx: at.ctx, title, disabled, shortcut, children };
  } catch (error) {
    console.error(`context.menu: ${item.id} failed:`, error);
    return null;
  }
}

function grouped(rows: ItemRow[]): Row[] {
  const groupOf = (row: ItemRow) => row.item.group ?? "other";
  const order = [...GROUPS];
  for (const row of rows) if (!order.includes(groupOf(row))) order.push(groupOf(row));
  const result: Row[] = [];
  for (const group of order) {
    const inGroup = rows.filter((row) => groupOf(row) === group);
    if (inGroup.length === 0) continue;
    if (result.length > 0) result.push(SEPARATOR);
    result.push(...inGroup);
  }
  return result;
}

// As `register` refuses a second package with one id, the later item goes, said once.
const reportedDuplicates = new Set<string>();

function withoutDuplicates(items: MenuItem[]): MenuItem[] {
  const seen = new Set<string>();
  const kept: MenuItem[] = [];
  for (const item of items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      kept.push(item);
      continue;
    }
    if (reportedDuplicates.has(item.id)) continue;
    reportedDuplicates.add(item.id);
    console.error(`context.menu: a second item named ${item.id} was dropped`);
  }
  return kept;
}

// The thread an item acts on: the target's, else the one around it, else the URL's.
function threadOf(picked: Picked, urlThread: string): string {
  const { target } = picked;
  if ("thread" in target) return target.thread;
  const isChatTab = target.kind === "tab" && !target.key.startsWith("terminal:");
  if (isChatTab) return target.key;
  if (picked.within) return threadOf(picked.within, urlThread);
  return urlThread;
}

const MAC_ORDER = ["Ctrl", "Alt", "Shift", "Cmd"];
const MAC_SYMBOLS: Record<string, string> = { Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Cmd: "⌘" };
const ARIA_NAMES: Record<string, string> = { Ctrl: "Control", Alt: "Alt", Shift: "Shift", Cmd: "Meta" };

// "Alt+Shift+/" reads ⌥⇧/ on a Mac and stays as written elsewhere; Mod is Cmd
// on a Mac and Ctrl elsewhere, as keys.ts matches it.
export function shortcutText(keys: string, isMac = IS_MAC): Shortcut {
  const parts = keys.split("+");
  const key = parts.pop()!;
  const modifiers = parts.map((part) => (part === "Mod" ? (isMac ? "Cmd" : "Ctrl") : part));
  const aria = [...modifiers.map((each) => ARIA_NAMES[each] ?? each), key].join("+");
  if (!isMac) return { text: [...modifiers, key].join("+"), aria };
  const symbols = MAC_ORDER.filter((each) => modifiers.includes(each)).map((each) => MAC_SYMBOLS[each]);
  return { text: symbols.join("") + key, aria };
}
