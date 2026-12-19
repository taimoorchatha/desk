// The owner turns a UI package off with disabledPackages in settings.json.
// main.tsx runs this before the first render, so a package that is off never
// shows. A desk that can't answer (signed out, or down) leaves every one on.
// Settings and the palette switch one at any time with switchPackage: it saves
// the file, then takes the package out of (or puts it back in) the open page.
import { announceGuardRailsChanged, deskFetch } from "./api.ts";
import { SHOWS_GUARD_RAILS } from "./guard-rail-packages.ts";
import { packageDefinition, putBack, registeredIds, unregister } from "./slots.tsx";

// Turning `settings` off would take away the switch that turns it back on, and
// `threads` holds the only standing link there, so neither is offered; the
// file still can turn them off. The guard-rail packages can't be turned off at all.
export const NOT_OFFERED = ["settings", "threads", ...SHOWS_GUARD_RAILS];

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

// Every package the owner may switch, and whether it is on: what is loaded, and
// what this page turned off.
export function switchablePackages(): { id: string; isOn: boolean }[] {
  const on = registeredIds().map((id) => ({ id, isOn: true }));
  const off = [...turnedOff].filter((id) => !registeredIds().includes(id)).map((id) => ({ id, isOn: false }));
  return [...on, ...off].filter(({ id }) => !NOT_OFFERED.includes(id));
}

// Each switch reads the file, then writes it, so two that overlap would each
// write a list that lacks the other's. They run one at a time instead.
let lastSwitch: Promise<unknown> = Promise.resolve();

// Saves the new list in settings.json, then applies it to this page. It reads
// the file just before it writes, so a switch made in another tab isn't lost.
// Returns the list of what is off. A failure throws and leaves the page as it was.
export function switchPackage(id: string, on: boolean): Promise<string[]> {
  const result = lastSwitch.then(() => saveSwitch(id, on));
  lastSwitch = result.catch(() => {});
  return result;
}

async function saveSwitch(id: string, on: boolean): Promise<string[]> {
  if (NOT_OFFERED.includes(id)) throw new Error(`${id} can't be turned off.`);
  const read = await deskFetch("/api/settings");
  if (!read.ok) throw new Error(await read.text());
  const current: string[] = (await read.json()).file?.disabledPackages ?? [];
  const off = on ? current.filter((each) => each !== id) : [...new Set([...current, id])];
  const write = await deskFetch("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings: { disabledPackages: off } }) });
  if (!write.ok) throw new Error(await write.text());
  if (on) {
    turnedOff.delete(id);
    // A name the file holds that no package here has: nothing to put back.
    const pkg = packageDefinition(id);
    if (pkg && !registeredIds().includes(id)) putBack(pkg);
  } else {
    turnedOff.add(id);
    unregister(id);
  }
  announceGuardRailsChanged();
  return off;
}
