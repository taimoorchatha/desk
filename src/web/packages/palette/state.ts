// Whether the palette is open. Module state rather than React state, because
// a command opens it from the key listener, outside any component.
let open = false;
const listeners = new Set<() => void>();

export function isPaletteOpen(): boolean {
  return open;
}

export function setPaletteOpen(next: boolean): void {
  open = next;
  for (const listener of listeners) listener();
}

export function subscribeToPalette(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
