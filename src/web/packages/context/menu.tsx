// Desk's right-click menu: the page's one contextmenu listener, and the menu
// it draws. It knows nothing about chats, panes or messages; every item comes
// from the context.menu slot (see item.ts), so turning the package off brings
// the browser's menu back everywhere.
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { commandById, threadInUrl } from "../../keys.ts";
import { contributionsOf, type Command, type Keybinding, type StatusItemProps } from "../../slots.tsx";
import type { Store } from "../../store.ts";
import { buildMenu, type ItemRow, type Registry, type Row } from "./build.ts";
import "./context.css";
import type { MenuItem } from "./item.ts";
import { place, type Placed, type Rect } from "./place.ts";
import { pickTarget, selectedUnder } from "./targets.ts";

// Module state rather than React state, so a key (package CMB) can open the
// menu from outside any component, as the palette's state does.
type Shown = { rows: Row[]; anchor: Rect };
let shown: Shown | null = null;
// Each opening draws a fresh menu, with nothing left from the last one.
let openings = 0;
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
  if (e.defaultPrevented) return;
  const selected = selectedUnder(window.getSelection(), before, e.target);
  const picked = pickTarget(e, selected);
  if (!picked) return;
  const rows = buildMenu(picked, { store, thread: threadInUrl() }, registryNow());
  if (rows.length === 0) return;
  e.preventDefault();
  const pointer = { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY };
  openMenu({ rows, anchor: pointer });
}

// Drawn through the status slot, which every shell and page shows.
export function ContextMenu({ store }: StatusItemProps) {
  useEffect(() => {
    const listener = (e: MouseEvent) => onContextMenu(e, store);
    window.addEventListener("pointerdown", rememberSelection, true);
    window.addEventListener("contextmenu", listener);
    return () => {
      window.removeEventListener("pointerdown", rememberSelection, true);
      window.removeEventListener("contextmenu", listener);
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
    return () => {
      const now = document.activeElement;
      const isMovedByItem = now !== null && now !== document.body && !menu?.contains(now);
      if (!isMovedByItem) before?.focus?.();
    };
  }, []);

  useEffect(() => {
    const outside = (e: Event) => {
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

  function onKeyDown(e: KeyboardEvent) {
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
      <MenuList rows={shown.rows} anchor={shown.anchor} shared={{ busy, choose }} foot={foot} menuRef={top} />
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

type ListProps = { rows: Row[]; anchor: Rect; shared: Shared; foot?: ReactNode; menuRef?: RefObject<HTMLDivElement | null> };

// One level of the menu: the top, or a submenu placed beside its item.
function MenuList({ rows, anchor, shared, foot, menuRef }: ListProps) {
  const own = useRef<HTMLDivElement>(null);
  const element = menuRef ?? own;
  const [placed, setPlaced] = useState<Placed | null>(null);
  const [child, setChild] = useState<{ id: string; anchor: Rect } | null>(null);
  const baseId = useId();

  useLayoutEffect(() => {
    const box = element.current!.getBoundingClientRect();
    setPlaced(place(anchor, { width: box.width, height: box.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [anchor]);

  // A browser focuses nothing with visibility: hidden, so the top menu takes
  // the focus only once it is placed and shown.
  const isPlaced = placed !== null;
  const isTop = menuRef !== undefined;
  useEffect(() => {
    if (isPlaced && isTop) element.current?.focus();
  }, [isPlaced]);

  function openChild(row: ItemRow, button: HTMLElement) {
    if (row.disabled || child?.id === row.item.id) return;
    const box = button.getBoundingClientRect();
    setChild({ id: row.item.id, anchor: { left: box.left, right: box.right, top: box.top, bottom: box.bottom } });
  }

  const position = placed ? { left: placed.left, top: placed.top, maxHeight: placed.maxHeight } : { left: anchor.right, top: anchor.top, visibility: "hidden" as const };
  return (
    <div ref={element} className="context-menu" role="menu" tabIndex={-1} style={position}>
      {rows.map((row, i) => {
        if (row.kind === "separator") return <div key={`separator-${i}`} role="separator" className="context-separator" />;
        const isSubmenu = row.item.submenu === true;
        const isOpen = child?.id === row.item.id;
        const reasonId = `${baseId}-${i}`;
        return (
          <div key={row.item.id} className="context-row">
            <button
              type="button"
              role="menuitem"
              className="context-item"
              aria-disabled={row.disabled ? "true" : undefined}
              aria-describedby={row.disabled ? reasonId : undefined}
              aria-keyshortcuts={row.shortcut?.aria}
              aria-haspopup={isSubmenu ? "menu" : undefined}
              aria-expanded={isSubmenu ? isOpen : undefined}
              onPointerEnter={(e) => (isSubmenu ? openChild(row, e.currentTarget) : setChild(null))}
              onClick={(e) => (isSubmenu ? openChild(row, e.currentTarget) : shared.choose(row))}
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
            {isOpen && <MenuList rows={row.children} anchor={child!.anchor} shared={shared} />}
          </div>
        );
      })}
      {foot}
    </div>
  );
}
