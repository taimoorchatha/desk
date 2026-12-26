// macOS: the sandbox-exec command line for a policy. Every path reaches the
// profile as a -D parameter, never pasted into its text, so no path can
// change the rules. In SBPL the last matching rule wins, so the denies at the
// end beat the allows before them.
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { realish } from "../tools/paths.ts";
import type { SandboxPolicy } from "../types.ts";
import { checkoutRoots } from "./index.ts";
import { SECRET_PARENT_PATTERNS, SECRET_PATTERNS, secretsAtTop } from "./secret-files.ts";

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

// The files and folders that steer Bun's imports, at any depth in desk's
// checkout (IMPORT_CONFIGS in index.ts says why).
const IMPORT_CONFIG = ["/(tsconfig|jsconfig|package)\\.json(/|$)", "/node_modules(/|$)"];


// No HEAD can be written elsewhere in the workspace, or a command could make
// the workspace, or a folder in it, a repo with a config it wrote.
function gitRules(workspace: string): string[] {
  return [
    `(deny file-write* ${regexes(GIT_CONTROL)})`,
    `(deny file-write-unlink (require-all (vnode-type DIRECTORY) ${regexes(GIT_PINNED)}))`,
    `(deny file-write* (require-all ${workspace} ${regexes(["/head$"])} (require-not ${regexes(GIT_HEADS)})))`,
  ];
}

// The only caches in ~/Library/Caches commands may read, never the whole
// folder: browsers keep the pages the owner visited there, and other apps
// their data (audit B-14). /usr/bin/python3 keeps each module's bytecode at
// com.apple.python/<the module's path>, so only its copies of /Applications
// and /Library (Xcode's standard library) are listed: the rest hold the
// owner's code from any folder, hidden ones included. Bun's cache is left out
// for the same reason; its entries are named by hash, so it can't be narrowed.
// desk-browsers holds desk's pinned Chromium; only browser policies list it (browserPolicy in index.ts).
export const BROWSERS_CACHE = "desk-browsers";
export const MAC_TOOL_CACHES = ["Homebrew", "pip", "go-build", "pnpm", "Yarn", "node-gyp", "ms-playwright", "typescript", "deno", "org.swift.swiftpm", "com.apple.python/Applications", "com.apple.python/Library", BROWSERS_CACHE];

// The readable toolchain caches as one filter per home, not one subpath each:
// sandbox-exec's start-up grows by about 0.7 ms per path. The subpath confines
// the regex to that home's caches folder, and the regex's count of folders
// pins a name to the path right below it, never one nested deeper. Only the
// names above reach the profile's text, and only those the policy lists.
function cacheFilters(readable: string[], homes: string[], param: (value: string) => string) {
  const covered: string[] = [];
  const filters: string[] = [];
  for (const home of homes) {
    const caches = join(home, "Library", "Caches");
    const names = MAC_TOOL_CACHES.filter((name) => readable.includes(join(caches, name)));
    if (names.length === 0) continue;
    covered.push(...names.map((name) => join(caches, name)));
    const folders = "/[^/]+".repeat(caches.split("/").length - 1);
    const pattern = `^${folders}/(${names.map((name) => name.replaceAll(".", "\\.")).join("|")})(/|$)`;
    filters.push(`(require-all (subpath ${param(caches)}) (regex #"${pattern}"))`);
  }
  return { covered, filters };
}

// macOS gives each user a temp folder of its own, whatever TMPDIR says: desk
// started over ssh or from cron has no TMPDIR, so tmpdir() is /tmp, yet other
// programs still keep their files here. Asked once, since it never changes.
// The empty env keeps desk's own (the model key) from a program outside the sandbox.
let userTemp = "";
function userTempDir(): string {
  // Only macOS has the folder, and only macOS runs this profile; tests build
  // the argv on Linux too, where getconf doesn't know the name.
  if (process.platform !== "darwin") return realish(tmpdir());
  if (!userTemp) userTemp = realish(execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { env: {} }).toString().trim());
  return userTemp;
}

// The per-user folder above T/. Its siblings C/ (every app's caches) and 0/
// (the user's own state) are owner-only like T/, and list every installed app
// (audit SBX-5), so commands may read none of the three.
function userFoldersRoot(): string {
  if (process.platform !== "darwin") return realish(tmpdir());
  return dirname(userTempDir());
}

// The owner's local ports for the browser (docs/spec/browser.md, "The owner's local ports").
export function isBrowserPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

// Chromium crashes at launch in this sandbox without two rules: one lets it
// register its own mach services, the other lets it open the power-management
// client (docs/spec/browser.md, "What was checked"). Each owner's port then
// opens exactly that port on localhost, with the network on or off; the rules
// come after the localhost deny because the last matching rule wins. A port is
// pasted into the profile's text, unlike a path, so only a whole number in
// range ever gets there.
function browserRules(localPorts: number[]): string[] {
  const rules = ['(allow mach-register (global-name-regex #"^org\\.chromium\\."))', '(allow iokit-open (iokit-user-client-class "RootDomainUserClient"))'];
  for (const port of localPorts) {
    if (!isBrowserPort(port)) throw new Error(`the browser can't be given port ${port}: ports run from 1024 to 65535`);
    rules.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
  }
  return rules;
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
  const caches = cacheFilters(policy.readable, homes, param);
  const outsideCaches = reachable.filter((path) => !caches.covered.includes(path));
  // Folders every program shares: other programs' temp files and caches, every
  // thread's temp folder, and mounted disks. Real paths, because the rules match
  // real paths; denying the /tmp symlink itself would also block /tmp/<workspace>.
  const shared = [...new Set([userFoldersRoot(), ...[tmpdir(), "/tmp", "/var/tmp", "/Volumes"].map(realish)])];

  const rules = [
    "(version 1)",
    "(deny default)",
    "(allow process* sysctl*)",
    // POSIX shared memory and semaphores have one namespace per machine, so a
    // command could open, read or unlink any of the owner's by name (audit
    // SBX-4). Only Python multiprocessing's names are allowed: its locks,
    // pools and shared_memory need them, and each name ends in random hex.
    '(allow ipc-posix-sem* ipc-posix-shm* (ipc-posix-name-prefix "/mp-") (ipc-posix-name-prefix "/psm_"))',
    // libnotify's page, read-only and holding no owner data; Apple's own
    // profiles allow it to every sandboxed process. Without it libc's
    // notify-backed caches fail, so localtime() re-reads the zone file on every
    // call and ls -l, Python logging and getpwuid slow 25 to 40-fold.
    '(allow ipc-posix-shm-read* (ipc-posix-name "apple.shm.notification_center"))',
    "(allow signal (target same-sandbox))",
    // The pasteboard holds whatever the owner copied, passwords included.
    '(allow mach-lookup (require-not (global-name "com.apple.pasteboard.1")))',
    // Filters side by side in one rule match if any does, so with a symlinked
    // home every path would be outside one of its two names.
    `(allow file-read* (require-all ${homes.map((home) => `(require-not (subpath ${param(home)}))`).join(" ")}))`,
    // Before the allow below, so a workspace or thread temp folder inside one still wins.
    `(deny file-read* ${subpaths(shared)})`,
    // xcrun, which runs /usr/bin/git, reads its cache in the per-user temp
    // folder. Without it every git call takes a second and prints errors.
    `(allow file-read* (literal ${param(join(userTempDir(), "xcrun_db"))}))`,
    `(allow file-read* ${subpaths(outsideCaches)} ${caches.filters.join(" ")})`,
    // Tools such as git stat each folder above the one they work in.
    `(allow file-read-metadata ${literals([...new Set(reachable.flatMap(ancestors))])})`,
    `(allow file-write* ${subpaths(inWorkspace)} (literal "/dev/null") (literal "/dev/tty")` +
      ' (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))',
  ];
  for (const hidden of policy.hidden) rules.push(`(deny file-read* file-write* (subpath ${param(hidden)}))`);
  // A terminal's device carries what the owner types, and owner-readable ttys
  // (mode 620) sit outside home, where reads are allowed. /dev/tty, a
  // command's own terminal, stays open (docs/security/audit.md, T-9).
  rules.push('(deny file-read* file-write* (regex #"^/dev/(ttys[0-9]+|pty[p-w][0-9a-f]|tty[p-w][0-9a-f])$"))');
  for (const guarded of policy.protected) rules.push(`(deny file-write* (subpath ${param(guarded)}))`);
  for (const root of checkoutRoots()) rules.push(`(deny file-write* (require-all (subpath ${param(root)}) ${regexes(IMPORT_CONFIG)}))`);
  // Renaming a folder above a protected path would move it out from under its
  // rule, so those folders can't be renamed or removed (their contents still can).
  const aboveProtected = [...new Set(policy.protected.flatMap(ancestors))];
  rules.push(`(deny file-write* ${literals(aboveProtected)})`);
  // A command may change what is in its workspace and temp folder, but not
  // the two folders' own entries: removing one, renaming it away, renaming
  // something onto it and swapping it all unlink or create that entry. One
  // put a link where its temp folder was, and the next command was granted the
  // link's target (audit B-1). Only these two operations are denied, because
  // tar and cp -p set the times of "." and fail when that is refused.
  rules.push(`(deny file-write-create file-write-unlink ${literals(inWorkspace)})`);
  rules.push('(deny file-write* (regex #"/\\.env[^/]*$"))');
  // .env files, keys and credentials files usually hold secrets
  // (secret-files.ts lists them). Only their bytes are denied: stat stays
  // allowed, so ls and git status still work in a repo that tracks one. Rules
  // match the real path, so a symlink to one is refused; a symlink named like
  // one is refused by denying its lookup, or it would open a target with any
  // name. A folder is left alone: Python virtualenvs are often named .env.
  // The owner's switch is for one workspace, so it lifts the rules for that
  // workspace only: a secret file anywhere else a command can read stays
  // hidden, a link in the workspace to one included (audit B-13, B-16).
  const switchedOn = policy.readEnvFiles ? ` (require-not (subpath ${param(policy.workspace)}))` : "";
  // The rest of the list is also lifted in the thread's own temp folder,
  // where test suites, desk's included, write fixture keys and a fake ~/.ssh,
  // then read and remove them. .env files keep their older rule there. The
  // cost: a command can move a workspace folder that holds a secret file into
  // its temp folder and read it there (SECURITY.md L-1). And under what the
  // owner opened on purpose (policy.granted): ~/.aws for an AWS server.
  const lifted = [...policy.writable, ...(policy.granted ?? []), ...(policy.readEnvFiles ? [policy.workspace] : [])];
  const notLifted = lifted.length > 0 ? ` (require-not (require-any ${subpaths(lifted)}))` : "";
  // One filter for some of the entries. Entries with the same exceptions
  // (none, or the five id_* keys' *.pub) share one regex: each filter adds to
  // every command's start-up.
  const anyOf = (entries: typeof SECRET_PATTERNS) => {
    const byExceptions = Map.groupBy(entries, (entry) => entry.unless.join(" "));
    const filters = [...byExceptions.values()].map((group) => {
      const matches = regexes(group.map((entry) => entry.match));
      const unless = group[0]!.unless;
      return unless.length === 0 ? matches : `(require-all ${matches} (require-not ${regexes(unless)}))`;
    });
    return `(require-any ${filters.join(" ")})`;
  };
  const notFolder = "(require-not (vnode-type DIRECTORY))";
  const isEnv = (entry: { name: string }) => entry.name === ".env*";
  const byExtension = (entry: { name: string }) => entry.name.startsWith("*.");
  const others = SECRET_PATTERNS.filter((entry) => !isEnv(entry));
  const envFile = `(require-all ${anyOf(SECRET_PATTERNS.filter(isEnv))} ${notFolder}${switchedOn})`;
  const otherFile = `(require-all ${anyOf(others)} ${notFolder}${notLifted})`;
  rules.push(`(deny file-read-data ${envFile} ${otherFile})`);
  rules.push(`(deny file-read* (require-all (vnode-type SYMLINK) (require-any ${envFile} ${otherFile})))`);
  // The rules match a path, so a secret file renamed, or its folder renamed
  // (.aws for .aws/credentials), would be readable under the new name. So
  // neither can be renamed or removed; a hard link to one is refused already,
  // and a .env can't be written at all (above). *.pem, *.key, *.p12 and *.pfx
  // are pinned only at the top of the workspace, those there when the command
  // starts, as bwrap hides them: packages ship test keys
  // (node_modules/agent-base/test/ssl-cert-snakeoil.key) and repos track
  // fixture keys, and pinning those broke rm -rf node_modules and git
  // checkout. One deeper down can be renamed and read (SECURITY.md L-1).
  // They are listed by path, with the other secret files at the top, not
  // matched by a regex that counts the workspace's folders: that regex added
  // 5 ms to every command's start-up.
  // clonefile(2) on a pinned folder would copy its files under a new name, so
  // it is refused too; cloning a file needs its bytes, which are denied.
  const pinned = `(require-all ${anyOf(others.filter((entry) => !byExtension(entry)))} ${notFolder}${notLifted})`;
  const atTop = policy.readEnvFiles ? [] : secretsAtTop(policy.workspace).files;
  rules.push(`(deny file-write-unlink ${pinned} ${literals(atTop)})`);
  const secretParent = `(require-all (vnode-type DIRECTORY) ${regexes(SECRET_PARENT_PATTERNS)}${notLifted})`;
  rules.push(`(deny file-write-unlink ${secretParent})`);
  rules.push(`(deny file-clone ${secretParent})`);
  rules.push(...gitRules(`(subpath ${param(policy.workspace)})`));

  if (policy.network) {
    // IPv4 only: an IPv6 socket reaches 127.0.0.1 as ::ffff:127.0.0.1, which
    // no SBPL localhost rule matches. Hosts with IPv6 also have IPv4 addresses.
    // The require-not alone never kept a command off 127.0.0.1 (not on 14.4,
    // 15.8 or 26.7); the deny at the end does.
    rules.push('(allow network-outbound (require-all (remote ip4 "*:*") (require-not (remote ip "localhost:*"))))');
    rules.push("(deny network* (remote unix-socket))");
    // Name lookups go through this one system socket; without it no host name resolves.
    rules.push('(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))');
    // "localhost" is every address of this machine, 0.0.0.0 included. On macOS
    // 15 and 26 this deny holds against the IPv4 allow only as the last network
    // rule, after the mDNSResponder allow: placed before that allow, or with no
    // unix-socket allow at all, it let a command reach local servers (CIX4-1 in
    // docs/security/audit.md; spawn.test.ts checks it on CI's macOS 15).
    rules.push('(deny network-outbound (remote ip "localhost:*") (remote ip4 "localhost:*") (remote tcp "localhost:*") (remote udp "localhost:*"))');
  }
  if (policy.browser) rules.push(...browserRules(policy.browser.localPorts));
  return [SANDBOX_EXEC, "-p", rules.join("\n"), ...params, "--", ...argv];
}
