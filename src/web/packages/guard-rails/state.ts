// One copy of what GET /api/guard-rails says, for everything this package
// draws. The rows come ready to show from src/permissions/guard-rails.ts;
// the browser only displays them, and can ask for an earlier
// permissions.json back. Nothing here can loosen a guard rail.
import { useSyncExternalStore } from "react";
import type { GuardRail } from "../../../permissions/guard-rails.ts";
import { announceGuardRailsChanged, deskFetch, postJson } from "../../api.ts";

// YOLO's values as the file has them, defaults filled in; null when desk can't read the file.
export type YoloFields = {
  available: boolean;
  network: boolean;
  riskCheck: boolean;
  inDevCheckout: boolean;
  newChats: boolean;
  capTokens: number;
  capTurns: number;
  offAfterClosedMinutes: number;
  minFreeGB: number;
};
// The sandbox's switch as saved, and whether DESK_UNSANDBOXED=1 overrides it this run; null when desk can't read it.
export type SandboxFields = { on: boolean; shellOff: boolean };
// "Skills run without asking" as saved; null when desk can't read it.
export type SkillsFields = { runWithoutAsking: boolean };
export type GuardRails = { rails: GuardRail[]; versions: string[]; sandbox?: SandboxFields | null; skills?: SkillsFields | null; yolo?: YoloFields | null };
// `error` is why the last read failed. The rows from before it stay shown.
type Shown = { answer: GuardRails | null; error: string | null };

let shown: Shown = { answer: null, error: null };
const listeners = new Set<() => void>();

function show(next: Shown): void {
  shown = next;
  for (const listener of listeners) listener();
}

async function read(): Promise<void> {
  const res = await deskFetch("/api/guard-rails").catch(() => null);
  if (res === null) return show({ ...shown, error: "Can't reach desk. Is it running?" });
  if (!res.ok) return show({ ...shown, error: await res.text() });
  const answer = await res.json().catch(() => null);
  // Checked because every part of the page reads these two lists.
  const isAnswer = Array.isArray(answer?.rails) && Array.isArray(answer?.versions);
  if (!isAnswer) return show({ ...shown, error: "desk's answer didn't list its guard rails." });
  show({ answer, error: null });
}

// Throws with the server's words when the write is refused. The answer is the
// new state of the page, the same as a read's.
async function save(path: string, changes: object): Promise<void> {
  const init = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(changes) };
  const res = await deskFetch(path, init).catch(() => null);
  if (res === null) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error(await res.text());
  show({ answer: await res.json(), error: null });
}

export function saveYolo(changes: Partial<YoloFields>): Promise<void> {
  return save("/api/guard-rails/yolo", changes);
}

// The badge reads the rows, which this answer already carries.
export function saveSkills(runWithoutAsking: boolean): Promise<void> {
  return save("/api/guard-rails/skills", { runWithoutAsking });
}

// The unsandboxed banner reads desk's status, not this, so it is told too.
export async function saveSandbox(on: boolean): Promise<void> {
  await save("/api/guard-rails/sandbox", { on });
  announceGuardRailsChanged();
}

// Parts of the page that ask at the same moment share one request.
let reading: Promise<void> | null = null;

export function reloadGuardRails(): Promise<void> {
  reading ??= read().finally(() => {
    reading = null;
  });
  return reading;
}

// Kept in the tab, because the notice is shown by the page load after the restore.
const RESTORED_KEY = "desk.guard-rails.restored";

// Throws with the server's words when the version can't be brought back.
// Otherwise the page loads again. The restored file can change what any
// section and any chat's mark shows (.env reading, peer mode), and each of
// those read it once as the page loaded. A fresh load is the one way to
// reach them all from this package, and it leaves no older read to land late.
export async function restoreVersion(stamp: string): Promise<void> {
  await postJson("/api/guard-rails/restore", { stamp });
  sessionStorage.setItem(RESTORED_KEY, stamp);
  location.reload();
}

// The version the last Restore brought back, for the page load after it.
export function restoredStamp(): string | null {
  // Tests render without a browser, where there is no sessionStorage.
  if (typeof sessionStorage === "undefined") return null;
  return sessionStorage.getItem(RESTORED_KEY);
}

export function forgetRestoredStamp(): void {
  sessionStorage.removeItem(RESTORED_KEY);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useGuardRails(): Shown {
  return useSyncExternalStore(subscribe, () => shown, () => shown);
}
