// The owner turns a UI package off with disabledPackages in settings.json.
// main.tsx runs this before the first render, so a package that is off never
// shows. A desk that can't answer (signed out, or down) leaves every one on.
import { deskFetch } from "./api.ts";
import { unregister } from "./slots.tsx";

// These show a loosened guard rail, which docs/principles.md 6 keeps in view
// while it is off, so settings.json can't turn them off. "yolo" is one: a chat
// can stay in YOLO, and its badge and notices are how the owner sees that.
export const SHOWS_GUARD_RAILS = ["guard-rails", "env-files", "yolo"];

// What the file turned off on this page. In dev mode an edit to the package
// list registers every built-in again, and these must leave again.
const turnedOff = new Set<string>();

export async function unregisterDisabledPackages(): Promise<void> {
  const res = await deskFetch("/api/settings").catch(() => null);
  if (!res?.ok) return;
  const answer = await res.json().catch(() => null);
  const disabled: string[] = answer?.file?.disabledPackages ?? [];
  for (const id of disabled) {
    if (SHOWS_GUARD_RAILS.includes(id)) continue;
    turnedOff.add(id);
    unregister(id);
  }
}

export function unregisterTurnedOff(): void {
  for (const id of turnedOff) unregister(id);
}
