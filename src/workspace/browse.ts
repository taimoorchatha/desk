// The folder picker's listing: the subfolders of one folder, so the owner can
// pick a workspace by browsing, since a browser never hands desk a real path.
// Names only: never files, never what a subfolder holds beyond a .git, and
// never desk's own data. The folder finally used still goes through
// checkFolder. See docs/spec/workspace-change.md, "The folder picker".
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { userHome } from "../config.ts";
import { hiddenPaths, protectedPaths } from "../sandbox/index.ts";
import { isInside, realish } from "../tools/paths.ts";

export type FolderEntry = { name: string; git: boolean; hidden: boolean; link?: true; own?: true };
export type FolderList = { path: string; parent: string | null; home: string; entries: FolderEntry[]; more: boolean };

export const MAX_ENTRIES = 500;
// One collator for every sort: localeCompare with options builds one per call,
// 10 to 45 times slower in Bun, and the listing blocks desk while it sorts.
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

function isDesksOwn(real: string, own: string[]): boolean {
  return own.some((path) => isInside(path, real));
}

function errorText(err: unknown, path: string): string {
  const code = (err as { code?: string }).code;
  if (code === "ENOENT") return `${path} doesn't exist`;
  if (code === "ENOTDIR") return `${path} is not a folder`;
  if (code === "EACCES" || code === "EPERM") return `desk can't open ${path}: no access`;
  return `desk can't open ${path}: ${String(err)}`;
}

// A link is a folder only if what it leads to is one; a broken link is neither.
function isFolderLink(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function listFolders(input?: string): FolderList | { problem: string } {
  const home = userHome();
  // Used as given: a folder's name can end in a space, and trimming would open
  // its neighbour. The picker trims what the owner types before asking.
  const isBlank = input === undefined || input.trim() === "";
  const typed = isBlank ? home : input;
  if (UNSEEN.test(typed)) return { problem: "a folder path can't hold control or invisible characters" };
  const isHomeRelative = typed === "~" || typed.startsWith("~/");
  const expanded = isHomeRelative ? home + typed.slice(1) : typed;
  if (!isAbsolute(expanded)) return { problem: `a folder path must be absolute, got "${typed}"` };

  const own = [...hiddenPaths(), ...protectedPaths()];
  let path: string;
  let dirents;
  try {
    path = realpathSync(expanded);
    if (isDesksOwn(path, own)) return { problem: `${expanded} is desk's own data` };
    if (!statSync(path).isDirectory()) return { problem: `${expanded} is not a folder` };
    dirents = readdirSync(path, { withFileTypes: true });
  } catch (err) {
    return { problem: errorText(err, expanded) };
  }

  const folders = dirents.filter((entry) => entry.isDirectory() || (entry.isSymbolicLink() && isFolderLink(join(path, entry.name))));
  // Visible folders first, so a home full of dot-folders still shows its projects.
  const sorted = folders
    .map((entry) => ({ name: entry.name, hidden: entry.name.startsWith("."), link: entry.isSymbolicLink() }))
    .sort((a, b) => Number(a.hidden) - Number(b.hidden) || collator.compare(a.name, b.name));
  const kept = sorted.slice(0, MAX_ENTRIES);

  const entries = kept.map(({ name, hidden, link }) => {
    const full = join(path, name);
    // A link is judged by where it leads, so a link to ~/.desk is greyed too.
    const isOwn = isDesksOwn(link ? realish(full) : full, own);
    const entry: FolderEntry = { name, git: !isOwn && existsSync(join(full, ".git")), hidden };
    if (link) entry.link = true;
    if (isOwn) entry.own = true;
    return entry;
  });
  const parent = path === "/" ? null : dirname(path);
  return { path, parent, home, entries, more: sorted.length > kept.length };
}
