// Keeps file tools inside the thread's workspace. Paths from the model are
// untrusted: resolve them, follow symlinks, and refuse anything that lands
// outside. This is a guard against mistakes; the OS sandbox (M3) is the boundary.
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export class OutsideWorkspaceError extends Error {}

function isInside(root: string, path: string): boolean {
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
function realish(path: string, depth = 0): string {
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
export function insideWorkspace(workspace: string, input: string): string {
  const root = realpathSync(workspace);
  const target = realish(resolve(root, input));
  if (!isInside(root, target)) {
    throw new OutsideWorkspaceError(`${input} is outside the workspace (${root})`);
  }
  return target;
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
