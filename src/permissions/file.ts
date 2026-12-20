// Every write desk makes to the owner's permissions.json goes through here,
// so each one can be undone: the file as it was is kept as a version first.
// Only the owner's guarded routes call it. No tool or command can: the file
// and its versions sit in DESK_HOME, which commands can't see.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadRules, type PeerMode } from "./rules.ts";

const KEPT_VERSIONS = 50;
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

// The file as the owner has it. loadRules has checked the sections desk
// knows; any other key (a later desk's, or the owner's own) is kept as it is.
export type OwnerFile = {
  rules?: unknown[];
  peers?: { mode?: PeerMode; workspaces?: Record<string, PeerMode> };
  readEnvFiles?: Record<string, boolean>;
  memory?: { saveWithoutAsking?: string[] };
  [other: string]: unknown;
};

function historyFolder(file: string): string {
  return join(dirname(file), "history", "permissions");
}

// The saved versions' stamps, newest first.
export function listPermissionVersions(file: string): string[] {
  const folder = historyFolder(file);
  if (!existsSync(folder)) return [];
  const stamps = readdirSync(folder).map((name) => name.replace(/\.json$/, ""));
  return stamps.filter((stamp) => STAMP.test(stamp)).sort().reverse();
}

// The same steps as the settings.json writer (src/settings/file.ts), repeated
// here on purpose: a guard rail's writes must not run through a file that
// desk may edit without the owner's approval.
function saveVersionThenWrite(file: string, text: string, now: Date): void {
  const temp = `${file}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  // A broken permissions.json stops every tool call, so desk never puts one
  // in place itself: the new text must load before it replaces the file.
  try {
    loadRules(temp);
  } catch (err) {
    rmSync(temp);
    throw new Error(`Nothing was written, because the result would not load: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (existsSync(file)) {
    const folder = historyFolder(file);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // Always after the newest version, so two writes in one millisecond (or a
    // clock set back) still get a version each, in the order they were made.
    const newest = listPermissionVersions(file)[0];
    const time = newest ? Math.max(now.getTime(), Date.parse(newest) + 1) : now.getTime();
    writeFileSync(join(folder, `${new Date(time).toISOString()}.json`), readFileSync(file), { mode: 0o600 });
    for (const old of listPermissionVersions(file).slice(KEPT_VERSIONS)) rmSync(join(folder, `${old}.json`));
  }
  // The owner may keep the file elsewhere (a dotfiles repo) and link to it.
  // A rename would replace the link with a file, and desk would stop reading
  // the owner's real one, so a link is written through instead. The temp file
  // isn't moved beside the link's target: that folder may be a workspace,
  // where a command could rewrite it between the check above and the rename.
  const isLink = lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
  if (isLink) {
    writeFileSync(file, text, { mode: 0o600 });
    rmSync(temp);
    return;
  }
  // Swapped in whole, so a crash leaves either the old file or the new one.
  renameSync(temp, file);
}

// Applies the owner's change to the file as it is now. A broken file throws
// and is left alone: the owner fixes it, or restores a version, first.
export function writePermissions(file: string, change: (owner: OwnerFile) => OwnerFile, now = new Date()): void {
  loadRules(file);
  const owner: OwnerFile = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  // A new file gets an empty rules list, which the rules file requires.
  const changed = { rules: [], ...change(owner) };
  saveVersionThenWrite(file, `${JSON.stringify(changed, null, 2)}\n`, now);
}

// Brings back a saved version exactly as it was, keeping the current file as
// a version too, even a broken one. False for a stamp that isn't in the list.
export function restorePermissions(file: string, stamp: string, now = new Date()): boolean {
  if (!listPermissionVersions(file).includes(stamp)) return false;
  const text = readFileSync(join(historyFolder(file), `${stamp}.json`), "utf8");
  saveVersionThenWrite(file, text, now);
  return true;
}
