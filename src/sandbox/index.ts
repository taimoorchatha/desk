// The OS sandbox every model command runs in, and the path rules the file
// tools share with it. Home is unreadable by default; hidden paths are never
// readable or writable; protected paths are readable but never writable.
// See docs/spec/m3.md, "The sandbox model".
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { config, homeNames, userHome } from "../config.ts";
import { loadSandboxSwitch } from "../permissions/sandbox-switch.ts";
import { isInside, realish } from "../tools/paths.ts";
import type { SandboxPolicy } from "../types.ts";
import { BWRAP, BWRAP_MISSING, bwrapArgs } from "./bwrap.ts";
import { NICE, NICE_ARGS } from "./nice.ts";
import { killLeftovers, killTree } from "./processes.ts";
import { BROWSERS_CACHE, isBrowserPort, MAC_TOOL_CACHES, SANDBOX_EXEC, seatbeltArgs } from "./seatbelt.ts";
import { ENV_TEMPLATES } from "./secret-files.ts";

export { killTree };
export { isSecretFile, isSecretFolder } from "./secret-files.ts";

// desk's own checkout: the code that is running now.
const checkout = resolve(import.meta.dir, "../..");
// A compiled desk runs from /$bunfs/ and has no checkout on disk; resolved,
// that would be /, which holds every folder.
const hasCheckout = !import.meta.dir.startsWith("/$bunfs/");

// The checkout's guard rails. The rest of the source stays writable so desk
// can edit itself (the owner's choice; docs/spec/m3.md names the accepted
// risk). node_modules is here because it runs unsandboxed and nobody reviews it.
const GUARD_RAILS = [
  "src/sandbox",
  "src/permissions",
  "src/http/guard.ts",
  "src/http/link.ts",
  "src/dev.ts",
  "src/main.ts",
  "src/serve.ts",
  "src/config.ts",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  // Its `paths` can swap a package that guard rails import (zod) for any file,
  // in bun run, test and build, as bunfig.toml's preload can (audit 2, SBX-2).
  "tsconfig.json",
  ".githooks",
  "node_modules",
  // These may spawn outside the sandbox (test/sandbox/audit.test.ts allows
  // them), so desk's own edits must never reach them.
  "src/service",
  "src/machines/ssh.ts",
  "src/machines/known-hosts.ts",
  // The one browser opener: it runs osascript outside the sandbox with a sign-in link.
  "src/cli/open.ts",
  // Sign-in decides who is the owner, and runs lsof and osascript outside the sandbox.
  "src/http/setup.ts",
  "src/http/sessions.ts",
  "src/http/signin.ts",
  "src/http/signin-dialog.ts",
  "src/http/client-process.ts",
  // The terminal runs the owner's shell outside the sandbox, and terminals.ts
  // decides who may type into it (docs/spec/terminal.md, owner-approved).
  "src/terminal",
  "src/http/terminals.ts",
  // Connectors: which addresses desk's own process may reach, where tokens
  // go, a local server's sandbox policy, and the sign-in callback outside the
  // session check (docs/spec/connectors.md, guard-rail change 4).
  "src/connectors/net.ts",
  "src/connectors/oauth.ts",
  "src/connectors/local.ts",
  "src/http/oauth-callback.ts",
  // These also spawn outside the sandbox or decide its paths (audit B-10).
  "src/checkpoints/git.ts",
  // These kill processes (procs.ts, watch.ts) or call native code (probe/macos.ts) in desk's own process.
  "src/pool/procs.ts",
  "src/pool/watch.ts",
  "src/pool/probe",
  // Calls libSystem through bun:ffi and kills the browser hosts a pid file names (GR-B9).
  "src/browser/host-pids.ts",
  "src/cli/remote.ts",
  "src/cli/doctor.ts",
  "src/tools/paths.ts",
  // Reads and writes trust.json, which decides what text reaches a system prompt (docs/spec/memory.md).
  "src/trust",
  // Decides whether a chat's memory save skips the owner's card (docs/spec/memory.md, MMB).
  "src/memory/consent.ts",
  "test/sandbox",
  // What a release is built and shipped from: `desk remote add` ships dist/ (A1-18).
  ".github",
  "scripts",
  "install.sh",
  ".npmrc",
  ".gitattributes",
  ".gitignore",
  "dist",
];

// Toolchain folders in home that commands may read.
const READABLE_IN_HOME = [".bun", ".cargo", ".rustup", ".nvm", ".npm", ".cache", ".local/bin", ".local/share/pnpm", ".gitconfig"];

// Each path as given and as its real path, so a ~/.ssh that is a symlink into
// a dotfiles repo is matched at both ends.
function bothEnds(paths: string[]): string[] {
  return [...new Set(paths.flatMap((path) => [path, realish(path)]))];
}

// DESK_HOME, the checkpoint store, every ~/.desk* entry and DESK_HIDE.
export function hiddenPaths(): string[] {
  const deskEntries = readdirSync(userHome()).filter((name) => name.startsWith(".desk"));
  const names = [".desk", ".desk-dev", ".desk-checkpoints", ...deskEntries];
  const inHomes = homeNames().flatMap((home) => names.map((name) => join(home, name)));
  return bothEnds([config.home, ...inHomes, ...config.hide]);
}

// desk's guard rails and the owner's permission rules. `.env*` files are
// protected too, by name, wherever they are (see isProtected), and so are
// trusted folders' skills (trustedSkillFolders).
// trust.json is left out: hidden with desk's data folder, it is out of reach
// already.
export function protectedPaths(): string[] {
  const rules = [join(config.home, "permissions.json"), ...homeNames().map((home) => join(home, ".desk", "permissions.json"))];
  const guardRails = GUARD_RAILS.map((path) => join(checkout, path));
  return bothEnds([...guardRails, ...rules]);
}

// A trusted folder's skills and agent profiles can reach a system prompt once
// the owner approves them, so no chat may change them, or the files beside an
// approved SKILL.md that it tells the model to run (#120; m5a.md review 2, 5).
// Only tightens: the owner edits them by hand. On Linux bwrap protects only
// paths that exist, so there a command can still create a missing folder; the
// file tools refuse it everywhere, and a new skill still needs approval.
const TRUSTED_FOLDER_PARTS = [".claude/skills", ".agents/skills", ".claude/agents"];

// The folders trust.json marks trusted, read leniently because only
// protection uses this: the strict reader trusts nothing when the file has a
// key it doesn't know (an owner's note, a newer desk's field), which would
// switch the protection off while the approvals wait to come back once the
// file is fixed. undefined when it isn't JSON with a folders list at all.
function trustedFolders(): string[] | undefined {
  const file = join(config.home, "trust.json");
  if (!existsSync(file)) return [];
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const folders = (json as { folders?: unknown } | null)?.folders;
  if (!Array.isArray(folders)) return undefined;
  const found: string[] = [];
  for (const entry of folders) {
    const hasFolder = typeof entry?.folder === "string" && isAbsolute(entry.folder);
    if (hasFolder && entry.trusted === true) found.push(entry.folder);
  }
  return found;
}

function partsOf(folders: string[]): string[] {
  const found: string[] = [];
  for (const folder of folders) {
    for (const part of TRUSTED_FOLDER_PARTS) {
      const path = join(folder, part);
      found.push(path);
      // The repository decides where a link leads: one to ~/.ssh would be
      // bound readable into chats on Linux, one to / would stop every write.
      // So a part that links out is protected only as the link itself; the
      // scan and agent profiles already skip what links out of the folder.
      // A link loop must not stop every write everywhere either.
      try {
        const real = realish(path);
        const realFolder = realish(folder);
        const staysInside = isInside(realFolder, real) && real !== realFolder;
        if (staysInside) found.push(real);
      } catch {}
    }
  }
  return [...new Set(found)];
}

// Every trusted folder's parts; none while trust.json can't be read at all
// (isProtected and trustedSkillFoldersIn cover that case).
export function trustedSkillFolders(): string[] {
  return partsOf(trustedFolders() ?? []);
}

// Only the trusted parts inside a policy's own folders. Elsewhere both
// sandboxes refuse every write already, while on Linux each part would be
// bound readable over the home cover, opening another project's skills (and
// .env files there) to every chat, and on macOS each adds rules to every
// command's start-up. While trust.json can't be read, the policy's own
// folders are protected as if trusted, the safe side, until it is fixed.
export function trustedSkillFoldersIn(roots: string[]): string[] {
  const folders = trustedFolders();
  if (folders === undefined) return partsOf(roots);
  return partsOf(folders).filter((path) => roots.some((root) => isInside(root, path)));
}

// Whether a path runs through a folder named like a trusted part, in any folder.
function holdsSkillFolderName(path: string): boolean {
  const names = foldCase(path).split(sep);
  return names.some((name, index) => TRUSTED_FOLDER_PARTS.includes(`${name}/${names[index + 1]}`));
}

// macOS volumes ignore letter case, so `DIST/x` is `dist/x` once `dist` exists,
// and realpath can't correct the case of a folder that doesn't exist yet (B-8).
// APFS folds like Unicode, not like ASCII: `bun\uFB01g.toml` opens as bunfig.toml.
// Upper then lower, because lowercasing alone leaves the ligatures and ſ alone.
function foldCase(path: string): string {
  if (process.platform !== "darwin") return path;
  return path.normalize("NFD").toLowerCase().toUpperCase().toLowerCase();
}

function isUnderAny(path: string, roots: string[]): boolean {
  const candidates = [path, realish(path)].map(foldCase);
  const foldedRoots = roots.map(foldCase);
  return candidates.some((candidate) => foldedRoots.some((root) => isInside(root, candidate)));
}

// `hidden` can be passed in by a caller that checks many paths at once.
export function isHidden(path: string, hidden = hiddenPaths()): boolean {
  return isUnderAny(path, hidden);
}

// The seatbelt profile's git rules (see seatbelt.ts), for the file tools.
const GIT_CONTROL = [/\/\.git$/i, /\/\.git\/(.+\/)?(config|config\.worktree|commondir)$/i, /\/\.git\/(.+\/)?hooks(\/|$)/i];
const GIT_HEADS = [/\/\.git(\/worktrees\/[^/]+)?\/(logs\/)?(refs\/remotes\/[^/]+\/)?head$/i, /\/\.git\/modules\/.+\/head$/i];

// A HEAD outside a git folder's own places could make its folder a repo.
function isStrayHead(path: string): boolean {
  // Lowercase only: foldCase does nothing off macOS, and no letter folds onto h, e, a or d.
  const isHead = basename(path).toLowerCase() === "head";
  return isHead && !GIT_HEADS.some((rule) => rule.test(path));
}

// A .env file the sandbox hides, for the notes about tools such as Bun that
// load .env files themselves. Which files are hidden is secret-files.ts's
// list, .env files among them. Any letter case, as in isProtected.
export function isSecretEnvName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith(".env") && !ENV_TEMPLATES.includes(lower);
}

// The checks ignore case because macOS file systems do: `.ENV.local` is the
// file a loader opens as `.env.local`.
export function isProtected(path: string): boolean {
  const candidates = [path, realish(path)];
  const isEnvFile = candidates.some((candidate) => basename(candidate).toLowerCase().startsWith(".env"));
  // Folded like isUnderAny: `.git/hoo\u212As` (a Kelvin sign) opens as `.git/hooks` on macOS (B-8).
  const isGitControl = candidates.some((candidate) => GIT_CONTROL.some((rule) => rule.test(foldCase(candidate))));
  const isStray = candidates.some(isStrayHead);
  const isImportConfig = candidates.some(isImportConfigInCheckout);
  // While trust.json can't be read, no folder's skills can be told apart, so all are refused by name.
  const folders = trustedFolders();
  const isSkillPart = folders === undefined ? candidates.some(holdsSkillFolderName) : isUnderAny(path, partsOf(folders));
  const isGuarded = isUnderAny(path, protectedPaths()) || isSkillPart;
  return isEnvFile || isGitControl || isStray || isImportConfig || isGuarded;
}

// Bun reads the nearest tsconfig.json or jsconfig.json, the nearest
// package.json (a package can import itself by name) and every node_modules
// above an importing file. One of these in src/, src/tsconfig.json with
// `paths` say, could swap what a guard rail imports, so they are protected at
// any depth in the checkout (audit 2, SBX-2). seatbelt.ts's IMPORT_CONFIG is
// the same rule; bwrap can't match names, so on Linux only the root ones are.
const IMPORT_CONFIGS = ["tsconfig.json", "jsconfig.json", "package.json", "node_modules"];
export function checkoutRoots(): string[] {
  return hasCheckout ? bothEnds([checkout]) : [];
}

function isImportConfigInCheckout(path: string): boolean {
  const folded = foldCase(path);
  for (const root of checkoutRoots().map(foldCase)) {
    if (!isInside(root, folded)) continue;
    const names = relative(root, folded).split(sep);
    if (names.some((name) => IMPORT_CONFIGS.includes(name))) return true;
  }
  return false;
}

// Why `folder` can't be a workspace or writable folder, or undefined when it
// can. A command can rename any folder it may write, which would move a hidden
// path out from under its deny rule, so a folder holding one is refused.
export function workspaceProblem(folder: string, hidden = hiddenPaths()): string | undefined {
  const real = realish(folder);
  const isRootOrHome = real === "/" || real === realish(userHome());
  if (isRootOrHome) return `${folder} can't be a workspace: it is / or your home folder`;
  // tmpdir() holds every chat's temp folder and other programs' files and
  // sockets, which the sandbox hides from commands (docs/security/audit.md B-4).
  const temp = realish(tmpdir());
  if (isInside(real, temp)) return `${folder} can't be a workspace: it holds ${temp}, where programs and chats keep their temp files`;
  for (const path of hidden) {
    const overlaps = isInside(path, real) || isInside(real, path);
    if (overlaps) return `${folder} can't be a workspace: it overlaps ${path}, which desk keeps hidden`;
  }
  return undefined;
}

// What commands may read inside home: the toolchain folders and DESK_READABLE,
// at both ends. Exported so the workspace folder check (src/workspace/folder.ts)
// refuses the model the very list the sandbox grants, not a copy that drifts.
export function readablePaths(): string[] {
  // On macOS also the toolchain caches in ~/Library/Caches. Read here, not
  // while this file loads: seatbelt.ts may still be loading then, since it
  // imports tools/paths.ts, which imports this file.
  // The browsers folder is left out: only browser policies may read it (browserPolicy).
  const commandCaches = MAC_TOOL_CACHES.filter((name) => name !== BROWSERS_CACHE);
  const macCaches = process.platform === "darwin" ? commandCaches.map((name) => `Library/Caches/${name}`) : [];
  const inHomes = homeNames().flatMap((home) => [...READABLE_IN_HOME, ...macCaches].map((path) => join(home, path)));
  return bothEnds([...inHomes, ...grantedPaths()]);
}

// What the owner opened with DESK_READABLE, at both ends. Kept apart from the
// toolchain folders so the sandbox leaves secret files under it readable
// (SandboxPolicy.granted).
export function grantedPaths(): string[] {
  return bothEnds(config.readable);
}

// Folders every program shares, which the sandbox hides from commands
// (seatbelt.ts, bwrap.ts): temp files and sockets, every chat's temp folder,
// macOS's per-user folders and mounted disks. Exported, as readablePaths is,
// so the workspace folder check refuses the model a move into them.
// /dev and /proc too: bwrap gives commands their own, and a workspace bound
// over them would hand over the owner's terminals and every process's
// environment, memory and view of the disk.
export function sharedFolders(): string[] {
  const fixed = ["/tmp", "/var/tmp", "/var/folders", "/Volumes", `/run/user/${process.getuid?.()}`, "/dev", "/proc"];
  return bothEnds([tmpdir(), ...fixed]);
}

// The per-thread temp folder, passed to commands as TMPDIR. Always the real
// folder at this one path, never whatever the path leads to: a command once
// swapped its temp folder for a link to ~/.config, and the next command was
// given the link's target as writable (docs/security/audit.md B-1). Anything
// else found at the path is removed, never followed.
export function threadTempDir(thread: string): string {
  mkdirSync(tmpdir(), { recursive: true, mode: 0o700 });
  const folder = join(realpathSync(tmpdir()), `desk-${thread}`);
  const entry = lstatSync(folder, { throwIfNoEntry: false });
  if (entry?.isDirectory()) return folder;
  if (entry) unlinkSync(folder);
  mkdirSync(folder, { mode: 0o700 });
  return folder;
}

// readEnvFiles comes from the owner's switch for this workspace, never from the model.
export function defaultPolicy(workspace: string, threadTmp: string, network: boolean, readEnvFiles = false): SandboxPolicy {
  const readable = readablePaths();
  const realWorkspace = realish(workspace);
  const policy: SandboxPolicy = {
    workspace: realWorkspace,
    // As given, never resolved: if the temp folder has become a link, the
    // policy must name the link, which sandboxedSpawn refuses, and not the
    // link's target, which it would grant (audit B-1).
    writable: [threadTmp],
    readable,
    granted: grantedPaths(),
    hidden: hiddenPaths(),
    protected: [...protectedPaths(), ...trustedSkillFoldersIn([realWorkspace, threadTmp])],
    network,
    readEnvFiles,
  };
  for (const folder of [policy.workspace, ...policy.writable]) {
    const problem = workspaceProblem(folder);
    if (problem) throw new Error(problem);
  }
  return policy;
}

// Where desk keeps its pinned Chromium (docs/spec/browser.md, "Where it
// lives"): a cache, since it can be downloaded again, and not DESK_HOME, which
// the sandbox hides. No sandboxed process can write it.
export function browsersFolder(): string {
  const home = userHome();
  if (process.platform === "darwin") return join(home, "Library", "Caches", BROWSERS_CACHE);
  const xdgCache = process.env.XDG_CACHE_HOME ?? "";
  const cache = isAbsolute(xdgCache) ? xdgCache : join(home, ".cache");
  return join(cache, BROWSERS_CACHE);
}

// The policy for the browser's host and its Chromium: what a command in the
// chat gets, plus the browsers folder to read, and the browser section that
// adds Chromium's two rules and the owner's localhost ports (seatbelt.ts).
export function browserPolicy(commandPolicy: SandboxPolicy, localPorts: number[]): SandboxPolicy {
  if (localPorts.length > 10) throw new Error("the browser can be given at most 10 local ports");
  for (const port of localPorts) {
    // desk's own port would let a page in the browser talk to desk itself.
    const isAllowed = isBrowserPort(port) && port !== config.port;
    if (!isAllowed) throw new Error(`the browser can't be given port ${port}: ports run from 1024 to 65535, and never desk's own`);
  }
  const readable = [...commandPolicy.readable, ...bothEnds([browsersFolder()])];
  return { ...commandPolicy, readable, browser: { localPorts } };
}

export function sandboxAvailable(): "seatbelt" | "bwrap" | undefined {
  if (process.platform === "darwin" && existsSync(SANDBOX_EXEC)) return "seatbelt";
  if (process.platform === "linux" && existsSync(BWRAP)) return "bwrap";
  return undefined;
}

// Who turned the sandbox off, if anyone: the shell that started desk with
// DESK_UNSANDBOXED=1, which wins for that run, or the owner's switch in
// Settings → Guard rails. The switch is read per call, so a change applies
// to the next program started. One already running keeps the sandbox it
// started in; agents, the browser host and local connectors compare it with
// this (startedUnsandboxed) and restart on their next use.
export function unsandboxedBy(): "shell" | "settings" | undefined {
  if (config.unsandboxed) return "shell";
  const isSwitchedOff = !loadSandboxSwitch(join(config.home, "permissions.json")).on;
  return isSwitchedOff ? "settings" : undefined;
}

// What /api/status reports. kind null means commands are refused.
// "still-running": the switch is back on, but a program started while it was
// off still runs without the sandbox, so YOLO stays paused and the banner
// stays up until the last one restarts or ends.
export function sandboxStatus(): { kind: "seatbelt" | "bwrap" | null } | { unsandboxed: true; by: "shell" | "settings" | "still-running" } {
  const by = unsandboxedBy();
  if (by) return { unsandboxed: true, by };
  if (liveUnsandboxed.size > 0) return { unsandboxed: true, by: "still-running" };
  return { kind: sandboxAvailable() ?? null };
}

// The command line to spawn: argv wrapped in the sandbox, or argv itself when
// the owner turned the sandbox off (unsandboxedBy), behind nice. inPidNamespace
// is true when bwrap runs the command, which ends everything it started with
// the pid namespace. It is decided here, from the sandbox in use, because the
// first word is nice and says nothing about the sandbox.
export function launchArgv(
  argv: string[],
  policy: SandboxPolicy,
  cwd: string,
  kind = sandboxAvailable(),
): { command: string[]; inPidNamespace: boolean; unsandboxed: boolean } {
  const homes = bothEnds(homeNames());
  const lowPriority = [NICE, ...NICE_ARGS];
  if (unsandboxedBy()) return { command: [...lowPriority, ...argv], inPidNamespace: false, unsandboxed: true };
  if (kind === "seatbelt") return { command: [...lowPriority, ...seatbeltArgs(argv, policy, homes)], inPidNamespace: false, unsandboxed: false };
  if (kind === "bwrap") return { command: [...lowPriority, ...bwrapArgs(argv, policy, homes, cwd)], inPidNamespace: true, unsandboxed: false };
  if (process.platform === "linux") throw new Error(BWRAP_MISSING);
  throw new Error(
    "desk found no sandbox for commands on this machine, so it won't run them. " +
      "Start desk with DESK_UNSANDBOXED=1 to run commands without one.",
  );
}

// Processes still running, killed with their trees if desk exits first.
const live = new Set<number>();
process.on("exit", () => {
  for (const pid of live) killTree(pid);
});
// Listening for a signal replaces Bun's default exit, so exit here; the exit
// handler above then cleans up.
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

// The live processes started with the sandbox off (sandboxStatus).
const liveUnsandboxed = new Set<number>();

// Whether the program sandboxedSpawn started as pid ran with the sandbox off.
// Asked right after the spawn, while it is sure to be in the set.
export function startedUnsandboxed(pid: number | undefined): boolean {
  return pid !== undefined && liveUnsandboxed.has(pid);
}

// Runs argv confined by the policy, in its own session, with stdout and
// stderr piped. When it exits or the signal fires, everything it started is
// killed. Throws when the policy's folders are refused or no sandbox exists.
// stdin is ignored unless asked for: an ACP agent takes its requests on stdin
// (docs/spec/acp.md, ACB). A pipe is only a channel desk writes into; the
// policy, not stdin, decides what the child can reach.
export function sandboxedSpawn(
  argv: string[],
  policy: SandboxPolicy,
  opts: { cwd: string; env: Record<string, string>; signal?: AbortSignal; stdin?: "pipe" },
): ChildProcess {
  // Only the policy's own hidden paths have deny rules a rename could escape,
  // so checkpoint git, which hides nothing, may write its shadow repo.
  for (const folder of [policy.workspace, ...policy.writable]) {
    const problem = workspaceProblem(folder, policy.hidden);
    if (problem) throw new Error(problem);
    // Checked here, as late as it can be: a folder swapped for a link since
    // the policy was built would otherwise grant whatever the link points at
    // (audit B-1). bwrap follows a link it is told to bind.
    const isItsOwnRealPath = realish(folder) === folder;
    if (!isItsOwnRealPath) throw new Error(`${folder} is a link, or is reached through one; desk won't let a command write there`);
  }
  const launch = launchArgv(argv, policy, opts.cwd);
  const [command, ...args] = launch.command;
  const stdin = opts.stdin ?? "ignore";
  const child = spawn(command!, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: [stdin, "pipe", "pipe"] });
  const pid = child.pid;
  if (pid === undefined) return child; // it failed to start; the child emits "error"
  live.add(pid);
  if (launch.unsandboxed) liveUnsandboxed.add(pid);
  const onAbort = () => killTree(pid);
  opts.signal?.addEventListener("abort", onAbort);
  if (opts.signal?.aborted) onAbort();
  child.once("exit", () => {
    live.delete(pid);
    liveUnsandboxed.delete(pid);
    opts.signal?.removeEventListener("abort", onAbort);
    if (!launch.inPidNamespace) killLeftovers(pid);
  });
  return child;
}
