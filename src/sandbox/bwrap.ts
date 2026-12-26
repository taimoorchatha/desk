// Linux: the bubblewrap command line for a policy. Its escape tests run in
// CI's Linux job. Later mounts cover earlier ones, so the hidden and protected paths come last.
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isInside, realish } from "../tools/paths.ts";
import type { SandboxPolicy } from "../types.ts";
import { secretsAtTop } from "./secret-files.ts";
import { SYSTEM_PATH } from "./nice.ts";

export const BWRAP_MISSING =
  "desk runs commands inside bubblewrap (bwrap), which isn't installed. Install it with " +
  "`sudo apt install bubblewrap` (Debian, Ubuntu) or `sudo dnf install bubblewrap` (Fedora), " +
  "or start desk with DESK_UNSANDBOXED=1 to run commands without a sandbox.";

// bwrap is looked up once, in system folders only (see nice.ts). A planted
// `bwrap` would run the command unsandboxed. When there is none,
// sandboxAvailable finds nothing at the fallback path.
export const BWRAP = Bun.which("bwrap", { PATH: SYSTEM_PATH }) ?? "/usr/bin/bwrap";

// Path-based unix sockets ignore network namespaces, so the folders that hold
// agent and docker sockets are always covered. ssh-agent lives in /tmp, gpg-agent
// and keyrings in /run/user/$UID.
const SOCKET_FOLDERS = ["/tmp", `/run/user/${process.getuid?.()}`];
const DOCKER_SOCKETS = ["/var/run/docker.sock", "/run/docker.sock"];

// bwrap can't glob, so only the .env files that already exist at the top of
// the workspace are protected, and hidden (see bwrapArgs), in any letter case.
function envFiles(workspace: string): string[] {
  const names = readdirSync(workspace).filter((name) => name.toLowerCase().startsWith(".env"));
  return names.map((name) => join(workspace, name));
}

// Each secret file at the top of the workspace (secretsAtTop) gets /dev/null
// bound over it and each secret folder an empty tmpfs, unless the owner lets
// the workspace's be read. bwrap follows a symlink to its target, so a file
// that links elsewhere hides its target.
function hiddenSecrets(policy: SandboxPolicy): { files: string[]; folders: string[] } {
  if (policy.readEnvFiles) return { files: [], folders: [] };
  return secretsAtTop(policy.workspace);
}

// A symlink is skipped: bwrap follows it, and its real path is in the list too.
function isRealEntry(path: string): boolean {
  return existsSync(path) && !lstatSync(path).isSymbolicLink();
}

// The git folders of linked worktrees and submodules under `gitDir`. A
// submodule's name can hold slashes, so its folder is the first one down
// modules/ that has a HEAD; it can have submodules and worktrees of its own.
function nestedGitDirs(gitDir: string): string[] {
  const found: string[] = [];
  for (const tree of ["worktrees", "modules"]) {
    const folder = join(gitDir, tree);
    if (isRealEntry(folder)) found.push(...gitDirsUnder(folder));
  }
  return found;
}

function gitDirsUnder(folder: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(folder, entry.name);
    if (existsSync(join(path, "HEAD"))) found.push(path, ...nestedGitDirs(path));
    else found.push(...gitDirsUnder(path));
  }
  return found;
}

// As with .env files, only the git control files that exist now, in the
// workspace's .git and in every git folder under it (see seatbelt.ts). Each git folder is
// first bound onto itself because a mount point can't be renamed or removed,
// so it can't be swapped for one with a new config. A .git file, a linked
// worktree's pointer to its git folder, is read-only.
// The folders between .git and a nested git folder (.git/modules, a slash-named
// submodule's .git/modules/libs, .git/worktrees) are pinned too, as seatbelt's
// GIT_PINNED does: renaming one would free a git folder's path for a planted one.
// Outermost first, so a parent's bind never covers a child's read-only files.
function gitBinds(workspace: string): string[] {
  const dotGit = join(workspace, ".git");
  if (!isRealEntry(dotGit)) return [];
  if (!lstatSync(dotGit).isDirectory()) return ["--ro-bind", dotGit, dotGit];
  const gitDirs = [dotGit, ...nestedGitDirs(dotGit)];
  const between = foldersAbove(gitDirs, [dotGit]);
  const pinned = [...new Set([...gitDirs, ...between])].sort((a, b) => a.length - b.length);
  const binds: string[] = [];
  for (const folder of pinned) {
    binds.push("--bind", folder, folder);
    if (!gitDirs.includes(folder)) continue;
    for (const name of ["config", "config.worktree", "commondir", "hooks"]) {
      const path = join(folder, name);
      if (existsSync(path)) binds.push("--ro-bind", path, path);
    }
  }
  return binds;
}

// Renaming a folder above a protected path would carry the path away from its
// bind, so each folder between it and its workspace or writable folder is bound
// onto itself, outermost first: a mount point can't be renamed or removed.
function foldersAbove(paths: string[], roots: string[]): string[] {
  const folders = new Set<string>();
  for (const path of paths) {
    const root = roots.find((root) => root !== path && isInside(root, path));
    if (root === undefined) continue;
    for (let folder = dirname(path); folder !== root; folder = dirname(folder)) folders.add(folder);
  }
  return [...folders].sort((a, b) => a.length - b.length);
}

// A path under a link is named through its parent's real path (#100): bwrap
// follows a link in a mount point from its own scratch root, where an absolute
// link's target doesn't exist, so it can't make the mount point. It is the same
// file either way. The last name is kept, so a path that is itself a link is
// handled as before: skipped, or its target covered (see bwrapArgs).
function underRealParent(paths: string[]): string[] {
  return [...new Set(paths.map((path) => join(realish(dirname(path)), basename(path))))];
}

export function bwrapArgs(argv: string[], givenPolicy: SandboxPolicy, givenHomes: string[], cwd: string): string[] {
  const homes = underRealParent(givenHomes);
  const policy = {
    ...givenPolicy,
    readable: underRealParent(givenPolicy.readable),
    hidden: underRealParent(givenPolicy.hidden),
    protected: underRealParent(givenPolicy.protected),
  };
  const args = [BWRAP, "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  // With /tmp, these hold every program's temp files and every thread's temp
  // folder. The thread's own folder, and a workspace in one, are bound back below.
  const sharedTemp = ["/var/tmp", realish(tmpdir())];
  const folders = [...new Set([...homes, ...SOCKET_FOLDERS, ...sharedTemp])].filter(isRealEntry);
  const roots = [policy.workspace, ...policy.writable];
  // A folder inside another is covered by it already, and one in a workspace
  // (such as a workspace at /tmp) is bound back whole. Neither would be a
  // mount point to remount below.
  const isCovered = (folder: string) => folders.some((other) => other !== folder && isInside(other, folder));
  const isBoundBack = (folder: string) => roots.some((root) => isInside(root, folder));
  const covers = folders.filter((folder) => !isCovered(folder) && !isBoundBack(folder));
  for (const folder of covers) args.push("--tmpfs", folder);
  for (const path of policy.readable) args.push("--ro-bind-try", path, path);
  for (const path of roots) args.push("--bind", path, path);
  for (const path of policy.hidden.filter(isRealEntry)) {
    if (lstatSync(path).isDirectory()) args.push("--tmpfs", path);
    else args.push("--ro-bind", "/dev/null", path);
  }
  // A bind mount moves with its folder, so renaming a parent can't free the file.
  const secrets = hiddenSecrets(policy);
  // A protected file inside a hidden folder is already out of reach under its
  // tmpfs; binding it back from the host would make it readable again. When
  // it is a symlink, its target elsewhere is covered with /dev/null like a
  // hidden .env: skipping it would leave it writable inside a chat's folder.
  const isInHidden = (path: string) => policy.hidden.some((hidden) => isInside(hidden, path));
  const isFile = (path: string) => isRealEntry(path) && statSync(path).isFile();
  const hiddenTargets = policy.protected.filter(isInHidden).map(realish).filter((path) => !isInHidden(path) && isFile(path));
  const covered = [...secrets.files, ...hiddenTargets];
  const bound = [...policy.protected, ...envFiles(policy.workspace)].filter((path) => isRealEntry(path) && !isInHidden(path));
  for (const folder of foldersAbove([...bound, ...secrets.files, ...secrets.folders], roots)) args.push("--bind", folder, folder);
  // After the .git binds, which would otherwise mount a file inside .git back
  // over its read-only bind or its cover.
  args.push(...gitBinds(policy.workspace));
  for (const path of bound.filter((path) => !covered.includes(path))) args.push("--ro-bind", path, path);
  for (const path of secrets.files) args.push("--ro-bind", "/dev/null", path);
  for (const path of secrets.folders) args.push("--tmpfs", path);
  for (const path of bound.filter((path) => hiddenTargets.includes(path))) args.push("--ro-bind", "/dev/null", path);
  // On most distros /var/run links to /run, and bwrap can't bind through a
  // link, so each socket is covered once at its real path.
  const dockerSockets = new Set(DOCKER_SOCKETS.filter(existsSync).map((socket) => realpathSync(socket)));
  for (const socket of dockerSockets) args.push("--ro-bind", "/dev/null", socket);
  // Last, once the folders bound back under them exist: the covers are
  // read-only, as on macOS, so a write outside the workspace fails instead of
  // landing in a tmpfs that is thrown away. Mounts under them stay writable.
  for (const folder of covers) args.push("--remount-ro", folder);
  // --unshare-ipc: System V shared memory, semaphores and queues belong to the
  // IPC namespace, not the mount one, so without it a command running as the
  // owner could attach to their desktop apps' segments (audit SBX-3).
  args.push("--unshare-pid", "--unshare-ipc", "--die-with-parent", "--new-session");
  if (!policy.network) args.push("--unshare-net");
  return [...args, "--chdir", cwd, "--", ...argv];
}
