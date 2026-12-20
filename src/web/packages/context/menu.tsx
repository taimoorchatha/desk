// Desk's right-click menu: the page's one contextmenu listener, and the menu
// it draws. It knows nothing about chats, panes or messages; every item comes
// from the context.menu slot (see item.ts), so turning the package off brings
// the browser's menu back everywhere.
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { commandById, isTextField, threadInUrl } from "../../keys.ts";
import { contributionsOf, type Command, type CommandContext, type Keybinding, type StatusItemProps } from "../../slots.tsx";
import type { Store } from "../../store.ts";
import { buildMenu, type ItemRow, type Registry, type Row } from "./build.ts";
import "./context.css";
import type { MenuItem, Picked } from "./item.ts";
import { place, type Placed, type Rect } from "./place.ts";
import { pickTarget, selectedUnder } from "./targets.ts";
import { isLongPressHeld, keepsBrowserMenu, watchTouch } from "./touch.ts";

// Module state rather than React state, so a key can open the menu from
// outside any component, as the palette's state does. fromKeys: opened by a
// key, so its first item takes the focus.
type Shown = { rows: Row[]; anchor: Rect; fromKeys?: boolean };
let shown: Shown | null = null;
// Each opening draws a fresh menu, with nothing left from the last one.
let openings = 0;
// The open menu's outer box and its top level, while it is open: see onContextMenu.
let openBoxes: { root: HTMLElement; top: HTMLElement } | null = null;
const listeners = new Set<() => void>();

export function openMenu(next: Shown | null): void {
  shown = next;
  if (next) openings++;
  for (const listener of listeners) listener();
}

export const closeMenu = () => openMenu(null);

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function registryNow(): Registry {
  const commands = new Set((contributionsOf("command") as Command[]).map((each) => each.id));
  return { items: contributionsOf("context.menu") as MenuItem[], commands, bindings: contributionsOf("keybinding") as Keybinding[] };
}

// What was selected when the right button went down; see selectedUnder.
let selectedBefore = "";

export function rememberSelection(e: PointerEvent): void {
  if (e.button !== 2) return;
  selectedBefore = window.getSelection()?.toString() ?? "";
}

// Any check that says "browser" returns without preventDefault, so the
// browser's own menu shows. An empty menu never shows.
export function onContextMenu(e: MouseEvent, store: Store): void {
  const before = selectedBefore;
  selectedBefore = "";
  // The browser's own contextmenu for the press that just opened the menu, such
  // as Chrome's on releasing the menu key in Windows. A right-click elsewhere
  // closed the menu on pointerdown, before this. Chrome with touch fires its
  // long-press contextmenu about 650 ms in, after desk's 500 ms timer opened
  // the menu, and focuses the pressed element first; the focus goes back into
  // the menu, so Esc stays the menu's and never stops a reply.
  if (shown) {
    e.preventDefault();
    const isFocusOutside = openBoxes !== null && !openBoxes.root.contains(document.activeElement);
    if (isFocusOutside) openBoxes!.top.focus();
    return;
  }
  if (e.defaultPrevented) return;
  const selected = selectedUnder(window.getSelection(), before, e.target);
  const picked = pickTarget(e, selected);
  if (!picked || keepsBrowserMenu(picked)) return;
  const rows = buildMenu(picked, { store, thread: threadInUrl() }, registryNow());
  if (rows.length === 0) return;
  e.preventDefault();
  const pointer = { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY };
  openMenu({ rows, anchor: pointer });
}

// Shift+F10 or the menu key: the menu for the focused element, below it, or
// null where the key stays the browser's. Only key presses reach this, through
// keys.ts, so it is the owner's press as a trusted right-click is.
export function menuForKeys(target: EventTarget | null, base: CommandContext): Shown | null {
  const picked = pickTarget({ shiftKey: false, isTrusted: true, target }, "");
  if (!picked) return null;
  const rows = buildMenu(picked, base, registryNow());
  if (rows.length === 0) return null;
  const box = (target as Element).getBoundingClientRect();
  // Top and bottom swap, so place() opens the menu below the element, or flips it above.
  return { rows, anchor: { left: box.left, right: box.left, top: box.bottom, bottom: box.top }, fromKeys: true };
}

// A long-press (touch.ts): the menu at the finger, unless one is open
// already, as after Chrome on Android's own contextmenu for the same press.
export function openFromTouch(picked: Picked, x: number, y: number, store: Store): boolean {
  if (shown) return false;
  const rows = buildMenu(picked, { store, thread: threadInUrl() }, registryNow());
  if (rows.length === 0) return false;
  openMenu({ rows, anchor: { left: x, right: x, top: y, bottom: y } });
  return true;
}

// Drawn through the status slot, which every shell and page shows.
export function ContextMenu({ store }: StatusItemProps) {
  useEffect(() => {
    const listener = (e: MouseEvent) => onContextMenu(e, store);
    window.addEventListener("pointerdown", rememberSelection, true);
    window.addEventListener("contextmenu", listener);
    const stopTouch = watchTouch((picked, x, y) => openFromTouch(picked, x, y, store));
    return () => {
      window.removeEventListener("pointerdown", rememberSelection, true);
      window.removeEventListener("contextmenu", listener);
      stopTouch();
      closeMenu();
    };
  }, [store]);
  const now = useSyncExternalStore(subscribe, () => shown, () => shown);
  return now ? <MenuRoot key={openings} shown={now} /> : null;
}

type Said = { text: string; isError: boolean };
// What every level of the menu shares: the item running, and how to choose one.
type Shared = { busy: string | null; choose: (row: ItemRow) => void };

function MenuRoot({ shown }: { shown: Shown }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<Said | null>(null);
  const [asking, setAsking] = useState<ItemRow | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const running = useRef(false);

  // Focus goes into the menu (MenuList moves it there once the menu is
  // shown), so Esc is the menu's and never stops a reply, and back where it
  // was on closing, unless an item moved it on purpose, such as to a new
  // chat's composer.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const menu = root.current;
    openBoxes = { root: root.current!, top: top.current! };
    return () => {
      openBoxes = null;
      const now = document.activeElement;
      const isMovedByItem = now !== null && now !== document.body && !menu?.contains(now);
      if (!isMovedByItem) before?.focus?.();
    };
  }, []);

  useEffect(() => {
    const outside = (e: Event) => {
      const isOpeningFinger = e.type === "touchmove" && isLongPressHeld();
      if (isOpeningFinger) return;
      if (!root.current?.contains(e.target as Node)) closeMenu();
    };
    // Only the owner's own scrolling closes the menu, never a scroll event:
    // a streaming chat and a terminal scroll the page themselves.
    const quiet = { capture: true, passive: true };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("wheel", outside, quiet);
    window.addEventListener("touchmove", outside, quiet);
    window.addEventListener("resize", closeMenu);
    window.addEventListener("blur", closeMenu);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("wheel", outside, true);
      window.removeEventListener("touchmove", outside, true);
      window.removeEventListener("resize", closeMenu);
      window.removeEventListener("blur", closeMenu);
    };
  }, []);

  function run(row: ItemRow, args: string) {
    if (running.current) return;
    running.current = true;
    setBusy(row.item.id);
    setSaid(null);
    // A slow item may finish after its menu closed and another opened; it
    // closes only the menu it was chosen from.
    const opening = openings;
    const closeOwnMenu = () => {
      if (openings === opening) closeMenu();
    };
    // Called with no await before it: the browser allows a clipboard write
    // only inside the click itself, and Safari refuses it after an await.
    let result: unknown;
    try {
      result = runItem(row, args);
    } catch (error) {
      result = Promise.reject(error);
    }
    Promise.resolve(result).then(
      (answer) => (typeof answer === "string" && answer ? setSaid({ text: answer, isError: false }) : closeOwnMenu()),
      (error) => setSaid({ text: error instanceof Error ? error.message : String(error), isError: true }),
    ).finally(() => {
      running.current = false;
      setBusy(null);
    });
  }

  function choose(row: ItemRow) {
    if (row.disabled || row.item.submenu) return;
    if (askOf(row.item)) return setAsking(row);
    run(row, "");
  }

  // The open menu takes every key, as a native menu does: stopped here, a key
  // never reaches desk's listener on window (keys.ts), so no shortcut such as
  // Alt+/ or Mod+K moves the focus out of a menu that stays open. Of what no
  // level took, Esc in the ask line closes the menu and Tab there stays in it.
  function onKeyDown(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.defaultPrevented) return;
    if (e.key === "Tab") return e.preventDefault();
    if (e.key !== "Escape") return;
    e.preventDefault();
    closeMenu();
  }

  const foot = (
    <>
      {asking && <Ask row={asking} onAnswer={(args) => run(asking, args)} />}
      {said && (
        <p className={said.isError ? "context-said error" : "context-said"} role={said.isError ? "alert" : "status"}>
          {said.text}
        </p>
      )}
    </>
  );
  return (
    <div ref={root} className="context-root" onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      <MenuList rows={shown.rows} anchor={shown.anchor} shared={{ busy, choose }} takeFocus={shown.fromKeys ? "first" : "menu"} close={closeMenu} foot={foot} menuRef={top} />
    </div>
  );
}

function askOf(item: MenuItem): string | undefined {
  if (item.ask) return item.ask;
  return item.command ? commandById(item.command)?.ask : undefined;
}

// A command item runs the command with the target's thread, as a key would.
function runItem({ item, ctx }: ItemRow, args: string): unknown {
  if (item.run) return item.run(ctx, args);
  return commandById(item.command!)!.run({ store: ctx.store, thread: ctx.thread }, args);
}

function Ask({ row, onAnswer }: { row: ItemRow; onAnswer: (args: string) => void }) {
  const [text, setText] = useState("");
  const ask = askOf(row.item)!;
  return (
    <form
      className="context-ask"
      onSubmit={(e) => {
        e.preventDefault();
        onAnswer(text);
      }}
    >
      <input autoFocus value={text} placeholder={ask} aria-label={ask} onChange={(e) => setText(e.target.value)} />
    </form>
  );
}

// takeFocus: what is focused once the menu is placed: the menu itself after a
// right-click, its first item after a key, nothing for a submenu the pointer opened.
type ListProps = { rows: Row[]; anchor: Rect; shared: Shared; takeFocus: "menu" | "first" | null; close: () => void; foot?: ReactNode; menuRef?: RefObject<HTMLDivElement | null> };
// opening: counts each time the submenu opens. It keys the submenu, so a key
// pressed on its item while it is open already draws it afresh, and its first
// item takes the focus again, as after the pointer took the focus back to the item.
type Child = { id: string; anchor: Rect; button: HTMLElement; byKey: boolean; opening: number };

// Letters typed within this long of each other make one word.
const TYPEAHEAD_MS = 500;

// One level of the menu: the top, or a submenu placed beside its item. Each
// level takes the keys pressed on its own items; a submenu's keys never reach
// the level around it.
function MenuList({ rows, anchor, shared, takeFocus, close, foot, menuRef }: ListProps) {
  const own = useRef<HTMLDivElement>(null);
  const element = menuRef ?? own;
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const typed = useRef({ text: "", at: 0 });
  const [placed, setPlaced] = useState<Placed | null>(null);
  const [child, setChild] = useState<Child | null>(null);
  // Roving tabindex: the item last focused is the one Tab would reach.
  const [active, setActive] = useState(0);
  const baseId = useId();
  const itemIndexes = rows.flatMap((row, i) => (row.kind === "item" ? [i] : []));

  useLayoutEffect(() => {
    const box = element.current!.getBoundingClientRect();
    setPlaced(place(anchor, { width: box.width, height: box.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [anchor]);

  // A browser focuses nothing with visibility: hidden, so a menu takes the
  // focus only once it is placed and shown.
  const isPlaced = placed !== null;
  const isTop = menuRef !== undefined;
  useEffect(() => {
    if (!isPlaced) return;
    if (takeFocus === "menu") element.current?.focus();
    if (takeFocus === "first") focusItem(0);
  }, [isPlaced, takeFocus]);

  function focusItem(position: number) {
    const count = itemIndexes.length;
    buttons.current[itemIndexes[(position + count) % count]!]?.focus();
  }

  function openChild(row: ItemRow, button: HTMLElement, byKey: boolean) {
    if (row.disabled) return;
    const isOpen = child?.id === row.item.id;
    if (isOpen && !byKey) return;
    const box = button.getBoundingClientRect();
    const opening = (child?.opening ?? 0) + 1;
    setChild({ id: row.item.id, anchor: { left: box.left, right: box.right, top: box.top, bottom: box.bottom }, button, byKey, opening });
  }

  function closeChild() {
    child?.button.focus();
    setChild(null);
  }

  // The pointer moves the focus too, so the keys go on from the item under it;
  // not while the owner types into the ask line. Only a pointer that really
  // moved: Chrome fires pointerenter, and a pointermove with no movement, on
  // an element that appears under a resting pointer, as a menu opened with
  // Shift+F10 often does, and Enter would then run that item, not the first.
  function onPointerMove(e: ReactPointerEvent<HTMLButtonElement>, row: ItemRow) {
    const hasMoved = e.movementX !== 0 || e.movementY !== 0;
    if (!hasMoved) return;
    const button = e.currentTarget;
    if (!isTextField(document.activeElement)) button.focus();
    if (row.item.submenu) openChild(row, button, false);
    else setChild(null);
  }

  function onKeyDown(e: KeyboardEvent) {
    const at = itemIndexes.findIndex((i) => buttons.current[i] === e.target);
    const isOnMenu = e.target === element.current;
    if (at === -1 && !isOnMenu) return;
    const move = (to: number) => {
      e.preventDefault();
      focusItem(to);
    };
    const isForward = e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey);
    const isBack = e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey);
    if (isForward) return move(at + 1);
    if (isBack) return move(at === -1 ? -1 : at - 1);
    if (e.key === "Home") return move(0);
    if (e.key === "End") return move(-1);
    const closesLevel = e.key === "Escape" || (e.key === "ArrowLeft" && !isTop);
    if (closesLevel) {
      e.preventDefault();
      return close();
    }
    const isLetter = e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (isLetter) {
      e.preventDefault();
      const now = Date.now();
      const isWord = now - typed.current.at < TYPEAHEAD_MS;
      typed.current = { text: (isWord ? typed.current.text : "") + e.key.toLowerCase(), at: now };
      const found = typeahead(itemIndexes.map((i) => (rows[i] as ItemRow).title), at, typed.current.text);
      if (found !== -1) focusItem(found);
      return;
    }
    if (at === -1) return;
    const row = rows[itemIndexes[at]!] as ItemRow;
    const isEnterOrSpace = e.key === "Enter" || e.key === " ";
    const opensChild = row.item.submenu && (isEnterOrSpace || e.key === "ArrowRight");
    if (opensChild) {
      e.preventDefault();
      return openChild(row, e.target as HTMLElement, true);
    }
    if (isEnterOrSpace) {
      e.preventDefault();
      shared.choose(row);
    }
  }

  const position = placed ? { left: placed.left, top: placed.top, maxHeight: placed.maxHeight } : { left: anchor.right, top: anchor.top, visibility: "hidden" as const };
  return (
    <div ref={element} className="context-menu" role="menu" tabIndex={-1} style={position} onKeyDown={onKeyDown}>
      {rows.map((row, i) => {
        if (row.kind === "separator") return <div key={`separator-${i}`} role="separator" className="context-separator" />;
        const isSubmenu = row.item.submenu === true;
        const isOpen = child?.id === row.item.id;
        const reasonId = `${baseId}-${i}`;
        const order = itemIndexes.indexOf(i);
        return (
          <div key={row.item.id} className="context-row">
            <button
              ref={(button) => void (buttons.current[i] = button)}
              type="button"
              role="menuitem"
              className="context-item"
              tabIndex={order === active ? 0 : -1}
              aria-disabled={row.disabled ? "true" : undefined}
              aria-describedby={row.disabled ? reasonId : undefined}
              aria-keyshortcuts={row.shortcut?.aria}
              aria-haspopup={isSubmenu ? "menu" : undefined}
              aria-expanded={isSubmenu ? isOpen : undefined}
              onFocus={() => setActive(order)}
              onPointerMove={(e) => onPointerMove(e, row)}
              onClick={(e) => (isSubmenu ? openChild(row, e.currentTarget, false) : shared.choose(row))}
            >
              <span className="context-title">{row.title}</span>
              {shared.busy === row.item.id ? <span className="context-key">…</span> : row.shortcut && <span className="context-key">{row.shortcut.text}</span>}
              {isSubmenu && (
                <span className="context-key" aria-hidden="true">
                  ›
                </span>
              )}
              {row.disabled && (
                <span id={reasonId} className="context-reason">
                  {row.disabled}
                </span>
              )}
            </button>
            {isOpen && <MenuList key={child!.opening} rows={row.children} anchor={child!.anchor} shared={shared} takeFocus={child!.byKey ? "first" : null} close={closeChild} />}
          </div>
        );
      })}
      {foot}
    </div>
  );
}

// The item a typed letter or word jumps to, or -1. One letter, or the same
// letter again, steps past the current item, so pressing it again cycles; a
// word typed quickly may match the current item itself.
export function typeahead(titles: string[], at: number, typed: string): number {
  const isOneLetter = [...typed].every((letter) => letter === typed[0]);
  const wanted = isOneLetter ? typed[0]! : typed;
  const start = isOneLetter ? at + 1 : Math.max(at, 0);
  for (let step = 0; step < titles.length; step++) {
    const i = (start + step) % titles.length;
    if (titles[i]!.toLowerCase().startsWith(wanted)) return i;
  }
  return -1;
}
