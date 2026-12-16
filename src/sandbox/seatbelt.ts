// macOS: the sandbox-exec command line for a policy. Every path reaches the
// profile as a -D parameter, never pasted into its text, so no path can
// change the rules. In SBPL the last matching rule wins, so the denies at the
// end beat the allows before them.
import { dirname } from "node:path";
import type { SandboxPolicy } from "../types.ts";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

// Every folder above `path`, up to /.
function ancestors(path: string): string[] {
  const found: string[] = [];
  let folder = dirname(path);
  while (folder !== path) {
    found.push(folder);
    path = folder;
    folder = dirname(folder);
  }
  return found;
}

// SBPL regexes have no flag to ignore case, but macOS file names do: git
// reading `commondir` opens a file created as `COMMONDIR`. So each letter
// becomes a class of both cases; the patterns below use no letter escapes.
function regexes(patterns: string[]): string {
  const ignoringCase = (pattern: string) => pattern.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
  return `(regex ${patterns.map((pattern) => `#"${ignoringCase(pattern)}"`).join(" ")})`;
}

// git runs what a repo's config and hooks name on the owner's next git
// command, outside the sandbox. commondir points git at another config. Each
// linked worktree and submodule has a git folder of its own under .git, so
// these rules match at any depth.
const GIT_CONTROL = ["/\\.git$", "/\\.git/(.+/)?(config|config\\.worktree|commondir)$", "/\\.git/(.+/)?hooks(/|$)"];
// git takes a folder that holds a valid HEAD for a git folder, before it looks
// for a .git above it. These are the only places a HEAD belongs.
const GIT_HEADS = ["/\\.git(/worktrees/[^/]+)?/(logs/)?(refs/remotes/[^/]+/)?head$", "/\\.git/modules/.+/head$"];
// Renaming one of these folders would take the files above out from under
// their rules, free a git folder's name for a prepared one, or carry a HEAD
// out of .git. A submodule's name can hold slashes, so no folder under
// modules/ can move.
const GIT_PINNED = ["/\\.git/worktrees(/[^/]+)?$", "/\\.git/modules(/|$)", "/\\.git(/worktrees/[^/]+)?/(logs|(logs/)?refs(/remotes(/[^/]+)?)?)$"];

// No HEAD can be written elsewhere in the workspace, or a command could make
// the workspace, or a folder in it, a repo with a config it wrote.
function gitRules(workspace: string): string[] {
  return [
    `(deny file-write* ${regexes(GIT_CONTROL)})`,
    `(deny file-write-unlink (require-all (vnode-type DIRECTORY) ${regexes(GIT_PINNED)}))`,
    `(deny file-write* (require-all ${workspace} ${regexes(["/head$"])} (require-not ${regexes(GIT_HEADS)})))`,
  ];
}

// `homes` is the home folder as given and as its real path.
export function seatbeltArgs(argv: string[], policy: SandboxPolicy, homes: string[]): string[] {
  const params: string[] = [];
  // Stores the value as a parameter and returns the expression that reads it.
  function param(value: string): string {
    const name = `P${params.length / 2}`;
    params.push("-D", `${name}=${value}`);
    return `(param "${name}")`;
  }
  const subpaths = (paths: string[]) => paths.map((path) => `(subpath ${param(path)})`).join(" ");
  const literals = (paths: string[]) => paths.map((path) => `(literal ${param(path)})`).join(" ");
  const inWorkspace = [policy.workspace, ...policy.writable];
  const reachable = [...inWorkspace, ...policy.readable];

  const rules = [
    "(version 1)",
    "(deny default)",
    "(allow process* sysctl* ipc-posix*)",
    "(allow signal (target same-sandbox))",
    // The pasteboard holds whatever the owner copied, passwords included.
    '(allow mach-lookup (require-not (global-name "com.apple.pasteboard.1")))',
    `(allow file-read* ${homes.map((home) => `(require-not (subpath ${param(home)}))`).join(" ")})`,
    `(allow file-read* ${subpaths(reachable)})`,
    // Tools such as git stat each folder above the one they work in.
    `(allow file-read-metadata ${literals([...new Set(reachable.flatMap(ancestors))])})`,
    `(allow file-write* ${subpaths(inWorkspace)} (literal "/dev/null") (literal "/dev/tty")` +
      ' (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))',
  ];
  for (const hidden of policy.hidden) rules.push(`(deny file-read* file-write* (subpath ${param(hidden)}))`);
  for (const guarded of policy.protected) rules.push(`(deny file-write* (subpath ${param(guarded)}))`);
  // Renaming a folder above a protected path would move it out from under its
  // rule, so those folders can't be renamed or removed (their contents still can).
  const aboveProtected = [...new Set(policy.protected.flatMap(ancestors))];
  rules.push(`(deny file-write* ${literals(aboveProtected)})`);
  rules.push('(deny file-write* (regex #"/\\.env[^/]*$"))');
  rules.push(...gitRules(`(subpath ${param(policy.workspace)})`));

  if (policy.network) {
    // IPv4 only: an IPv6 socket reaches 127.0.0.1 as ::ffff:127.0.0.1, which
    // no SBPL localhost rule matches. Hosts with IPv6 also have IPv4 addresses.
    rules.push('(allow network-outbound (remote ip4 "*:*"))');
    rules.push("(deny network* (remote unix-socket))");
    rules.push('(deny network-outbound (remote ip4 "localhost:*"))');
    // Name lookups go through this one system socket; without it no host name resolves.
    rules.push('(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))');
  }
  return [SANDBOX_EXEC, "-p", rules.join("\n"), ...params, "--", ...argv];
}
