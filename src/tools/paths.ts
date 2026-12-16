// Keeps file tools inside the thread's workspace. Paths from the model are
// untrusted: resolve them, follow symlinks, and refuse anything that lands
// outside, is hidden, or is protected and about to be written. The file tools
// run in desk's own process, so this is where they meet the sandbox's rules.
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isHidden, isProtected } from "../sandbox/index.ts";

export class OutsideWorkspaceError extends Error {}

// True when `path` is `root` or lies under it.
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  const leavesRoot = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  return !leavesRoot;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

// Real path of the nearest part that exists, with the missing rest appended,
// so a new file is checked through any symlinked folder above it. A dangling
// symlink (a cloned repo can ship one) is checked by where it points, since
// writing through it would create the file there.
export function realish(path: string, depth = 0): string {
  if (depth > 40) throw new OutsideWorkspaceError(`${path}: too many symlinks`);
  try {
    return realpathSync(path);
  } catch {
    if (isSymlink(path)) return realish(resolve(dirname(path), readlinkSync(path)), depth + 1);
    const parent = dirname(path);
    if (parent === path) return path;
    return resolve(realish(parent, depth + 1), relative(parent, path));
  }
}

// Returns the absolute real path for `input` (relative to the workspace or
// absolute), or throws OutsideWorkspaceError.
export function insideWorkspace(workspace: string, input: string, access: "read" | "write" = "read"): string {
  const root = realpathSync(workspace);
  const given = resolve(root, input);
  const target = realish(given);
  if (!isInside(root, target)) {
    throw new OutsideWorkspaceError(`${input} is outside the workspace (${root})`);
  }
  if (isHidden(given)) throw new OutsideWorkspaceError(`${input} is hidden from desk's tools`);
  if (access === "write" && isProtected(given)) {
    throw new OutsideWorkspaceError(`${input} is protected: desk's tools can't change it; the owner edits it by hand`);
  }
  return target;
}

// macOS's open(2) flag that fails if any part of the path is a symlink.
const O_NOFOLLOW_ANY = 0x20000000;

// Opens a real path that insideWorkspace returned. A process a command left
// running can swap a folder on that path for a symlink after the check, so the
// open follows none. Linux has no such flag; there the open is checked by
// where it landed, after it may have created an empty file.
function openChecked(abs: string, flags: number): number {
  const moved = () => new OutsideWorkspaceError(`${abs} changed while desk was opening it; try again`);
  if (process.platform === "darwin") {
    try {
      return openSync(abs, flags | O_NOFOLLOW_ANY, 0o666);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw moved();
      throw error;
    }
  }
  const fd = openSync(abs, flags | constants.O_NOFOLLOW, 0o666);
  if (readlinkSync(`/proc/self/fd/${fd}`) === abs) return fd;
  closeSync(fd);
  throw moved();
}

// O_NONBLOCK: a FIFO swapped in after a check would otherwise block the open.
export function readChecked(abs: string): Buffer {
  const fd = openChecked(abs, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writeChecked(abs: string, content: string): void {
  const fd = openChecked(abs, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC);
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

// The key for ToolCtx.seen is the absolute real path from insideWorkspace; the
// value is this hash of the file's raw bytes.
export function fileHash(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// A workspace the owner types or sets in the environment may start with ~,
// which no shell has expanded.
export function expandHome(path: string): string {
  const isHomeRelative = path === "~" || path.startsWith("~/");
  return isHomeRelative ? homedir() + path.slice(1) : path;
}

// Path to show the model and the UI: relative to the workspace.
export function shown(workspace: string, absolute: string): string {
  return relative(realpathSync(workspace), absolute) || ".";
}

// shown() for many paths, with one realpath of the workspace for all of them.
export function shownPaths(workspace: string, paths: string[]): string[] {
  const realWorkspace = realpathSync(workspace);
  return paths.map((path) => relative(realWorkspace, path) || ".");
}
