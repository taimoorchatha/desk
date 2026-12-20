// Where a menu goes so none of it is off-screen. It opens right of and below
// its anchor (the pointer, or a submenu's item) and flips left or up where it
// would cross the window's edge; taller than the window, it is clamped and scrolls.
export type Rect = { left: number; top: number; right: number; bottom: number };
export type Size = { width: number; height: number };
export type Placed = { left: number; top: number; maxHeight: number };

const SPARE = 8;

export function place(anchor: Rect, size: Size, view: Size): Placed {
  const maxHeight = view.height - 2 * SPARE;
  const height = Math.min(size.height, maxHeight);
  const fitsRight = anchor.right + size.width + SPARE <= view.width;
  const fitsBelow = anchor.top + height + SPARE <= view.height;
  const left = fitsRight ? anchor.right : anchor.left - size.width;
  const top = fitsBelow ? anchor.top : anchor.bottom - height;
  return { left: clamp(left, view.width - size.width - SPARE), top: clamp(top, view.height - height - SPARE), maxHeight };
}

function clamp(value: number, max: number): number {
  return Math.max(SPARE, Math.min(value, max));
}
