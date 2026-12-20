// Touch. A long-press opens desk's menu only where a long-press means nothing
// else: a chat row, a tab, a tool step, a pane's empty space. On message text
// a phone selects words on a long-press, so there it stays the browser's, and
// the message's ⋯ is the touch route. iOS Safari fires no contextmenu, hence
// the timer; Chrome on Android fires one by itself, hence keepsBrowserMenu.
import type { Picked } from "./item.ts";
import { pickTarget } from "./targets.ts";

export const LONG_PRESS_MS = 500;
// A finger that moves further than this is scrolling or dragging, not pressing.
const SLOP_PX = 8;
const LONG_PRESS_KINDS = ["chat", "tab", "tool", "pane"];

// open: answers whether a menu opened.
export type OpenAt = (picked: Picked, x: number, y: number) => boolean;

let lastPointerType = "";
let pending: { pointer: number; x: number; y: number; timer: ReturnType<typeof setTimeout> } | null = null;
// The finger that opened the menu, until it lifts.
let heldPointer: number | null = null;
// Lifting that finger may click the row under it, which would open the chat.
let swallowClick = false;

export function opensOnLongPress(picked: Picked): boolean {
  return LONG_PRESS_KINDS.includes(picked.target.kind);
}

// A contextmenu right after a touch is Chrome on Android's long-press, so the
// same rule as the timer's applies to it.
export function keepsBrowserMenu(picked: Picked): boolean {
  return lastPointerType === "touch" && !opensOnLongPress(picked);
}

// The menu closes on the owner's touchmove outside it, but not on the opening
// finger's own small moves as it lifts.
export function isLongPressHeld(): boolean {
  return heldPointer !== null;
}

export function pressStarted(e: PointerEvent, open: OpenAt): void {
  lastPointerType = e.pointerType;
  swallowClick = false;
  cancelPending();
  const isFirstFinger = e.pointerType === "touch" && e.isPrimary;
  if (!isFirstFinger) return;
  const picked = pickTarget({ shiftKey: false, isTrusted: e.isTrusted, target: e.target }, "");
  if (!picked || !opensOnLongPress(picked)) return;
  const { pointerId: pointer, clientX: x, clientY: y } = e;
  const timer = setTimeout(() => {
    pending = null;
    if (!open(picked, x, y)) return;
    heldPointer = pointer;
    swallowClick = true;
  }, LONG_PRESS_MS);
  pending = { pointer, x, y, timer };
}

export function pressMoved(e: PointerEvent): void {
  if (!pending || pending.pointer !== e.pointerId) return;
  const moved = Math.hypot(e.clientX - pending.x, e.clientY - pending.y);
  if (moved > SLOP_PX) cancelPending();
}

// pointercancel too: the browser took the touch over to scroll.
export function pressEnded(e: PointerEvent): void {
  if (pending?.pointer === e.pointerId) cancelPending();
  if (heldPointer === e.pointerId) heldPointer = null;
}

export function clickAfterPress(e: MouseEvent): void {
  if (!swallowClick) return;
  swallowClick = false;
  e.preventDefault();
  e.stopPropagation();
}

function cancelPending(): void {
  if (pending) clearTimeout(pending.timer);
  pending = null;
}

// Capture, so the press is seen before any package's own handler, and the
// click after a long-press is stopped before it reaches the row.
export function watchTouch(open: OpenAt): () => void {
  const started = (e: PointerEvent) => pressStarted(e, open);
  const quiet = { capture: true, passive: true };
  window.addEventListener("pointerdown", started, quiet);
  window.addEventListener("pointermove", pressMoved, quiet);
  window.addEventListener("pointerup", pressEnded, quiet);
  window.addEventListener("pointercancel", pressEnded, quiet);
  window.addEventListener("click", clickAfterPress, true);
  return () => {
    cancelPending();
    heldPointer = null;
    window.removeEventListener("pointerdown", started, true);
    window.removeEventListener("pointermove", pressMoved, true);
    window.removeEventListener("pointerup", pressEnded, true);
    window.removeEventListener("pointercancel", pressEnded, true);
    window.removeEventListener("click", clickAfterPress, true);
  };
}
