// Linux: the bubblewrap command line for a policy. Written from bwrap's
// documentation; it has not run on Linux yet (release W adds that CI job).
// Later mounts cover earlier ones, so the hidden and protected paths come last.
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { realish } from "../tools/paths.ts";
import type { SandboxPolicy } from "../types.ts";
import { isSecretEnvName } from "./index.ts";

export const BWRAP_MISSING =
  "desk runs commands inside bubblewrap (bwrap), which isn't installed. Install it with " +
  "`sudo apt install bubblewrap` (Debian, Ubuntu) or `sudo dnf install bubblewrap` (Fedora), " +
  "or start desk with DESK_UNSANDBOXED=1 to run commands without a sandbox.";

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

// A secret .env gets /dev/null bound over it unless the owner lets the
// workspace's .env files be read. bwrap follows a symlink to its target, so a
// .env that links elsewhere hides its target; a folder can't take /dev/null.
function hiddenEnvFiles(policy: SandboxPolicy): string[] {
  if (policy.readEnvFiles) return [];
  const secret = envFiles(policy.workspace).filter((path) => isSecretEnvName(basename(path)));
  return secret.filter((path) => existsSync(path) && statSync(path).isFile());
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
function gitBinds(workspace: string): string[] {
  const dotGit = join(workspace, ".git");
  if (!isRealEntry(dotGit)) return [];
  if (!lstatSync(dotGit).isDirectory()) return ["--ro-bind", dotGit, dotGit];
  const binds: string[] = [];
  for (const gitDir of [dotGit, ...nestedGitDirs(dotGit)]) {
    binds.push("--bind", gitDir, gitDir);
    for (const name of ["config", "config.worktree", "commondir", "hooks"]) {
      const path = join(gitDir, name);
      if (existsSync(path)) binds.push("--ro-bind", path, path);
    }
  }
  return binds;
}

export function bwrapArgs(argv: string[], policy: SandboxPolicy, homes: string[], cwd: string): string[] {
  const args = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  // With /tmp, these hold every program's temp files and every thread's temp
  // folder. The thread's own folder, and a workspace in one, are bound back below.
  const sharedTemp = ["/var/tmp", realish(tmpdir())];
  for (const folder of new Set([...homes, ...SOCKET_FOLDERS, ...sharedTemp])) {
    if (isRealEntry(folder)) args.push("--tmpfs", folder);
  }
  for (const path of policy.readable) args.push("--ro-bind-try", path, path);
  for (const path of [policy.workspace, ...policy.writable]) args.push("--bind", path, path);
  for (const path of policy.hidden.filter(isRealEntry)) {
    if (lstatSync(path).isDirectory()) args.push("--tmpfs", path);
    else args.push("--ro-bind", "/dev/null", path);
  }
  // A bind mount moves with its folder, so renaming a parent can't free the file.
  const hiddenEnv = hiddenEnvFiles(policy);
  const bound = [...policy.protected, ...envFiles(policy.workspace)].filter(isRealEntry);
  for (const path of bound.filter((path) => !hiddenEnv.includes(path))) args.push("--ro-bind", path, path);
  for (const path of hiddenEnv) args.push("--ro-bind", "/dev/null", path);
  args.push(...gitBinds(policy.workspace));
  // On most distros /var/run links to /run, and bwrap can't bind through a
  // link, so each socket is covered once at its real path.
  const dockerSockets = new Set(DOCKER_SOCKETS.filter(existsSync).map((socket) => realpathSync(socket)));
  for (const socket of dockerSockets) args.push("--ro-bind", "/dev/null", socket);
  args.push("--unshare-pid", "--die-with-parent", "--new-session");
  if (!policy.network) args.push("--unshare-net");
  return [...args, "--chdir", cwd, "--", ...argv];
}
