// Finds the instruction files (AGENTS.md and the like) a new chat in a folder would load,
// and cuts what loads to fit the caps. It only reads: whether a file is approved, and what
// the prompt says around it, belong to other parts of the instructions package.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isHidden, isSecretEnvName } from "../sandbox/index.ts";
import { isInside } from "../tools/paths.ts";

// The first name a folder has is its file; AGENTS.md wins because it is the open format.
const NAMES = ["AGENTS.md", "CLAUDE.md", join(".claude", "CLAUDE.md")];
const MAX_FILE_READ = 256 * 1024;
export const MAX_FROM_ONE_FILE = 16 * 1024;
const MAX_IN_ALL = 32 * 1024;

// path: the real file, to read, de-duplicate and approve; link: the name it has in its
// folder, which is how desk names it. A link's target can be any file under that folder,
// so its path is anyone's text, newlines included.
export type FoundFile = { path: string; link: string; text: string; hash: string };
export type SkippedFile = { path: string; reason: string };
export type Found = { stop: string; files: FoundFile[]; skipped: SkippedFile[] };

// path: the name the cut note gives for the rest of the file.
export type Loadable = { path: string; text: string; source: "owner" | "folder" };
export type Loaded = Loadable & { bytes: number; cut: boolean };

// Files come farthest folder first, so the closest file is last and wins where they disagree.
export function findInstructionFiles(folder: string, home: string): Found {
  const start = realpathSync(folder);
  const isRoot = dirname(start) === start;
  if (isRoot) return { stop: start, files: [], skipped: [] };
  const stop = findStop(start, realpathSync(home));
  const files: FoundFile[] = [];
  const skipped: SkippedFile[] = [];
  const seen = new Set<string>();
  for (const dir of foldersFrom(stop, start)) {
    const name = NAMES.find((candidate) => existsSync(join(dir, candidate)));
    if (name === undefined) continue;
    const path = join(dir, name);
    // A chat can make its folder's file unreadable, or rename it mid-walk: skip it, don't throw.
    try {
      const real = realpathSync(path);
      if (seen.has(real)) continue;
      seen.add(real);
      const read = readText(dir, real);
      if ("reason" in read) skipped.push({ path, reason: read.reason });
      else files.push({ path: real, link: path, text: read.text, hash: read.hash });
    } catch {
      skipped.push({ path, reason: "can't be read" });
    }
  }
  return { stop, files, skipped };
}

// The nearest folder holding .git (a folder, or a worktree's file), never above home and
// never the filesystem root. Without one, the chat's folder alone.
function findStop(start: string, home: string): string {
  let dir = start;
  while (true) {
    const parent = dirname(dir);
    const isRoot = parent === dir;
    if (isRoot) return start;
    // A folder outside home would otherwise climb through home's ancestors (/Users).
    const isAboveHome = dir !== home && isInside(dir, home);
    if (isAboveHome) return start;
    if (existsSync(join(dir, ".git"))) return dir;
    if (dir === home) return start;
    dir = parent;
  }
}

function foldersFrom(stop: string, start: string): string[] {
  const folders = [start];
  let dir = start;
  while (dir !== stop) {
    dir = dirname(dir);
    folders.unshift(dir);
  }
  return folders;
}

// A chat can plant a link it can't read through. Whoever can write a link in a folder can
// read what's under it, so a link stays in its own folder, and never to a file the
// sandbox hides from chats (desk's data, .env files).
function readText(dir: string, real: string): { text: string; hash: string } | { reason: string } {
  if (!isInside(dir, real)) return { reason: `points outside ${dir}` };
  const isSecret = isHidden(real) || isSecretEnvName(basename(real));
  if (isSecret) return { reason: "hidden from chats" };
  const bytes = readBounded(real);
  if ("reason" in bytes) return bytes;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { reason: "not UTF-8 text" };
  }
  if (text.includes("\0")) return { reason: "not UTF-8 text" };
  if (text.trim() === "") return { reason: "empty" };
  return { text, hash: createHash("sha256").update(bytes).digest("hex") };
}

// One open, and every check on that open file, so a file swapped in after a check is never
// read. Non-blocking, so a FIFO can't hang desk's only thread; no-follow, so the path can't
// become a link after realpath checked it.
function readBounded(real: string): Buffer | { reason: string } {
  const fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { reason: "not a file" };
    if (info.size > MAX_FILE_READ) return { reason: "over 256 KB" };
    // One byte more than the cap, so a file that grew since fstat still shows as too big.
    const buffer = Buffer.alloc(MAX_FILE_READ + 1);
    let length = 0;
    while (length < buffer.length) {
      const got = readSync(fd, buffer, length, buffer.length - length, null);
      if (got === 0) break;
      length += got;
    }
    if (length > MAX_FILE_READ) return { reason: "over 256 KB" };
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

// Takes files in prompt order (the owner's first, then the folder's farthest first). Each
// gives at most 16 KB, and 32 KB in all; the budget goes to the owner's file, then the
// closest, so the farthest folder's file is cut first. The cut note isn't counted.
export function capInstructions(files: Loadable[]): Loaded[] {
  const owner = files.filter((file) => file.source === "owner");
  const closestFirst = files.filter((file) => file.source === "folder").reverse();
  const capped = new Map<Loadable, Loaded>();
  let left = MAX_IN_ALL;
  for (const file of [...owner, ...closestFirst]) {
    const loaded = cut(file, Math.min(MAX_FROM_ONE_FILE, left));
    left -= loaded.bytes;
    capped.set(file, loaded);
  }
  return files.map((file) => capped.get(file)!);
}

function cut(file: Loadable, limit: number): Loaded {
  const bytes = Buffer.from(file.text, "utf-8");
  if (bytes.length <= limit) return { ...file, bytes: bytes.length, cut: false };
  let end = limit;
  // Back off to a character's first byte, so a cut never splits a character.
  const isContinuation = (byte: number) => (byte & 0b1100_0000) === 0b1000_0000;
  while (end > 0 && isContinuation(bytes[end]!)) end -= 1;
  const kept = bytes.subarray(0, end).toString("utf-8");
  const kb = Number((end / 1024).toFixed(1));
  const note = `[cut at ${kb} KB; the rest is in ${file.path}]`;
  const text = kept === "" ? note : `${kept}\n${note}`;
  return { ...file, text, bytes: end, cut: true };
}
