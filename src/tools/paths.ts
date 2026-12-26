// Keeps file tools inside the thread's workspace. Paths from the model are
// untrusted: resolve them, follow symlinks, and refuse anything that lands
// outside, is hidden, or is protected and about to be written. The file tools
// run in desk's own process, so this is where they meet the sandbox's rules.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isHidden, isProtected, isSecretEnvName, isSecretFile, isSecretFolder } from "../sandbox/index.ts";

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

// Why a secret file (src/sandbox/secret-files.ts) is refused, and the
// owner's way to allow reading it.
export const SECRET_REFUSAL =
  "desk hides .env files, private keys and credentials files (such as .ssh/, id_rsa, *.pem, .netrc, .aws/credentials) from its tools and commands because they usually hold secrets " +
  "(.env.example, .env.sample, .env.template and .pub keys stay readable). " +
  "The owner can let this workspace's be read in Settings, or with readEnvFiles in permissions.json; writing a .env file stays refused either way.";

// The refusal for a secret file reached by any of `paths` (a link and its
// target), naming a .env file as one, since that is the case people know.
export function secretRefusal(input: string, paths: string[]): string {
  const isEnv = paths.some((path) => isSecretEnvName(basename(path)));
  const what = isEnv ? "a .env file" : "a key or credentials file";
  return `${input} is ${what}: ${SECRET_REFUSAL}`;
}

// A workspace is stored as its real path. If the folder is later removed or
// swapped for a symlink, resolving it again would follow the link wherever it
// points, so every use first checks the stored path is still its own real path.
export function swappedFolder(workspace: string): string | undefined {
  let real: string;
  try {
    real = realpathSync(workspace);
  } catch {
    return `This chat's folder ${workspace} no longer exists; desk won't work in it.`;
  }
  if (real === workspace) return undefined;
  return linkMessage(workspace, real);
}

// For a sandbox policy built from the stored folder: the folder it actually
// grants must be the stored one, or it was swapped since swappedFolder passed.
export function linkedPolicy(workspace: string, granted: string): string | undefined {
  if (granted === workspace) return undefined;
  return linkMessage(workspace, granted);
}

function linkMessage(workspace: string, real: string): string {
  return `This chat's folder ${workspace} is now a link to ${real}; desk won't follow it.`;
}

// A .git folder that doesn't exist yet on the way to `target`, any letter
// case. Commands can never create one (seatbelt.ts denies it), so a write
// that makes one would plant a repo whose config and hooks run on the
// owner's next git command (audit B-9).
function newGitFolder(root: string, target: string): string | undefined {
  let folder = root;
  for (const part of relative(root, target).split(sep)) {
    folder = join(folder, part);
    const isGitName = part.toLowerCase() === ".git";
    if (isGitName && !existsSync(folder)) return folder;
  }
  return undefined;
}

// Returns the absolute real path for `input` (relative to the workspace or
// absolute), or throws OutsideWorkspaceError. readEnvFiles is the owner's
// switch for the workspace (ToolCtx.readEnvFiles), never the model's.
export function insideWorkspace(workspace: string, input: string, access: "read" | "write" = "read", readEnvFiles = false): string {
  const swapped = swappedFolder(workspace);
  if (swapped) throw new OutsideWorkspaceError(swapped);
  const root = workspace;
  const given = resolve(root, input);
  const target = realish(given);
  if (!isInside(root, target)) {
    throw new OutsideWorkspaceError(`${input} is outside the workspace (${root})`);
  }
  if (isHidden(given)) throw new OutsideWorkspaceError(`${input} is hidden from desk's tools`);
  // Both names, so a symlink to a secret file and a secret file linking
  // elsewhere are refused alike. A .env write is refused below as protected,
  // switch or not. A secret folder (.ssh) is refused whole, so list_files and
  // search never start inside one.
  const names = [given, target];
  const isSecret = names.some((path) => isSecretFile(path) || isSecretFolder(path));
  const isHiddenSecretRead = access === "read" && isSecret && !readEnvFiles;
  if (isHiddenSecretRead) throw new OutsideWorkspaceError(secretRefusal(input, names));
  if (access === "write" && isProtected(given)) {
    throw new OutsideWorkspaceError(`${input} is protected: desk's tools can't change it; the owner edits it by hand`);
  }
  if (access === "write" && newGitFolder(root, target)) {
    throw new OutsideWorkspaceError(`${input} would create a .git folder: desk's tools can't, only the owner can (git init)`);
  }
  return target;
}

// macOS's open(2) flag that fails if any part of the path is a symlink.
const O_NOFOLLOW_ANY = 0x20000000;

// Opens a real path that insideWorkspace returned. A process a command left
// running can swap a folder on that path for a symlink after the check, so the
// open follows none. Linux has no such flag, so a read is checked by where it
// landed, and a write goes through a folder held open (openInHeldFolder).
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
  const isWrite = (flags & (constants.O_CREAT | constants.O_TRUNC)) !== 0;
  if (isWrite) return openInHeldFolder(abs, flags, moved);
  const fd = openSync(abs, flags | constants.O_NOFOLLOW, 0o666);
  if (readlinkSync(`/proc/self/fd/${fd}`) === abs) return fd;
  closeSync(fd);
  throw moved();
}

// Linux, for a write. Checking where an open landed comes too late: by then
// O_TRUNC has emptied a file outside the workspace and O_CREAT has made one.
// So the folder is opened first and checked to be the one at that path; the
// file is then opened inside that folder, which no later swap can change.
function openInHeldFolder(abs: string, flags: number, moved: () => Error): number {
  const folder = dirname(abs);
  let folderFd: number;
  try {
    folderFd = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw moved();
    throw error;
  }
  try {
    const isStillThere = readlinkSync(`/proc/self/fd/${folderFd}`) === folder;
    if (!isStillThere) throw moved();
    return openSync(`/proc/self/fd/${folderFd}/${basename(abs)}`, flags | constants.O_NOFOLLOW, 0o666);
  } finally {
    closeSync(folderFd);
  }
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

// For a scan over many files: the bytes of a regular file of at most maxBytes,
// and undefined for anything else. The type and size come from the open file,
// not from what the path named a moment before. The size can still change
// after it is checked, and this read is synchronous, so it stops one byte past
// the checked size: a file that grew is skipped, not read to its new end.
export function readCheckedFile(abs: string, maxBytes: number): Buffer | undefined {
  const fd = openChecked(abs, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    const isScannable = stats.isFile() && stats.size <= maxBytes;
    if (!isScannable) return undefined;
    const bytes = Buffer.allocUnsafe(stats.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    const grew = length > stats.size;
    return grew ? undefined : bytes.subarray(0, length);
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
