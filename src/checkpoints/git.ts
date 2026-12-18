// Checkpoints: a shadow git repo per workspace records its files before a step
// runs, so the owner can rewind them. The repo lives in ~/.desk-checkpoints,
// outside the workspace and DESK_HOME, and git runs in the sandbox with only
// the workspace and the shadow repo writable. Nothing the owner's global git
// config or the workspace says can steer git.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { sandboxedSpawn } from "../sandbox/index.ts";
import type { SandboxPolicy } from "../types.ts";

// sandboxedSpawn's signature, so a test can watch or wrap the calls.
export type SpawnFn = typeof sandboxedSpawn;

// skipped: told the files a snapshot couldn't read, which it left out.
export type CheckpointDeps = { spawn?: SpawnFn; storeRoot?: string; skipped?: (paths: string[]) => void };

type Repo = { workspace: string; shadow: string; spawn: SpawnFn };

// info/attributes outranks every .gitattributes in the workspace. It turns off
// the transforms a workspace file could ask for: filters and diff or merge
// drivers (commands), and line-ending, $Id$ and encoding rewrites, which need
// no config and would make a restore differ from what was recorded.
const ATTRIBUTES = "* -filter -diff -merge -text -eol -ident -working-tree-encoding\n";
// Only these folders are skipped: what an install or a build makes again, and
// caches, which can hold tens of thousands of files and would be hashed and
// stored on every step. The workspace's own .gitignore, which the
// model can write, never decides what a checkpoint or a rewind covers
// (docs/security/audit.md A1-11): git is told to read this list alone, and
// to add ignored files too. Pathspecs repeat the list for `git add`, where
// no exclude file can be named.
const IGNORED_FOLDERS = [
  "node_modules", "dist", "build", "target", ".next", ".nuxt", ".gradle", ".cache",
  ".venv", "venv", "env", "__pycache__", ".pytest_cache", ".mypy_cache", ".tox",
];
const EXCLUDES = IGNORED_FOLDERS.map((folder) => `${folder}/\n`).join("");
// The sandbox refuses every write to a .env* file, which checkpoint git runs
// under, so a restore could never put one back and every rewind that had to
// would fail. Files only: a folder named .env is a virtualenv and stays.
const isEnvFile = (path: string) => basename(path).toLowerCase().startsWith(".env");

export function defaultStoreRoot(): string {
  return join(homedir(), ".desk-checkpoints");
}

export function shadowDir(workspace: string, storeRoot: string): string {
  const id = createHash("sha1").update(realpathSync(workspace)).digest("hex");
  return join(storeRoot, id);
}

// desk's own PATH can start with a workspace folder (bun run puts
// node_modules/.bin first), where a model command could plant a `git`. So git
// comes from fixed system folders only, and never from inside the workspace.
export const SYSTEM_PATH = "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";
let systemGit: string | undefined;

// On macOS /usr/bin/git is a shim that asks xcrun which git to run, and xcrun
// keeps its answer in a cache file in the per-user temp folder. The sandbox
// won't let git write there, so where nothing has made the cache yet (a fresh
// login, CI's runner) every call prints "couldn't create cache file" and takes
// seconds (2 to 36 s measured). The real git sits in the developer folder and
// needs no cache. xcode-select runs outside the sandbox, so it gets an empty
// environment: desk's DEVELOPER_DIR must not pick the git that checkpoints
// run, which can read .env files that model commands can't.
const XCODE_SHIM = "/usr/bin/git";
function behindShim(path: string): string {
  if (process.platform !== "darwin" || path !== XCODE_SHIM) return path;
  try {
    const developerDir = execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8", env: {} }).trim();
    const real = join(developerDir, "usr/bin/git");
    return existsSync(real) ? realpathSync(real) : path;
  } catch {
    return path;
  }
}

function gitBinary(workspace: string): string {
  if (systemGit === undefined) {
    const found = SYSTEM_PATH.split(":").map((dir) => join(dir, "git")).find((path) => existsSync(path));
    if (found === undefined) throw new Error(`checkpoints need git in ${SYSTEM_PATH}`);
    systemGit = behindShim(realpathSync(found));
  }
  const fromWorkspace = relative(workspace, systemGit);
  const insideWorkspace = !fromWorkspace.startsWith("..") && !isAbsolute(fromWorkspace);
  if (insideWorkspace) throw new Error(`checkpoints refuse to run ${systemGit}, which is inside the workspace`);
  return systemGit;
}

type GitResult = { code: number | null; stdout: string; stderr: string };

async function runGit(repo: Repo, args: string[]): Promise<GitResult> {
  const argv = [
    gitBinary(repo.workspace),
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "core.autocrlf=false",
    // A detached gc would outlive the call and the sandbox's cleanup.
    "-c", "gc.autoDetach=false",
    // No gc at all: it would pack the refs, and snapshot reads the branch's
    // loose ref file instead of spawning rev-parse.
    "-c", "gc.auto=0",
    "-c", "user.name=desk",
    "-c", "user.email=desk@localhost",
    ...args,
  ];
  const env = {
    PATH: SYSTEM_PATH,
    GIT_DIR: repo.shadow,
    GIT_WORK_TREE: repo.workspace,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const policy: SandboxPolicy = {
    workspace: repo.workspace,
    writable: [repo.shadow],
    readable: [],
    hidden: [],
    protected: [],
    network: false,
    // Only desk's own git runs here, and a snapshot that can't read a .env fails.
    readEnvFiles: true,
  };
  const child = repo.spawn(argv, policy, { cwd: repo.workspace, env });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("close", resolve);
    child.once("error", reject);
  });
  return { code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
}

async function git(repo: Repo, args: string[]): Promise<string> {
  const result = await runGit(repo, args);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

async function open(workspace: string, deps: CheckpointDeps): Promise<Repo> {
  const storeRoot = deps.storeRoot ?? defaultStoreRoot();
  mkdirSync(storeRoot, { recursive: true, mode: 0o700 });
  const real = realpathSync(workspace);
  // desk stores a chat's folder as its real path. When that no longer holds,
  // the folder or one above it became a link, and git would record or restore
  // whatever folder the link leads to (docs/security/audit.md A1-23).
  if (real !== workspace) throw new Error(`${workspace} now leads to ${real}, so checkpoints won't follow it`);
  const shadow = shadowDir(real, realpathSync(storeRoot));
  mkdirSync(shadow, { recursive: true, mode: 0o700 });
  const repo = { workspace: real, shadow, spawn: deps.spawn ?? sandboxedSpawn };
  if (!existsSync(join(shadow, "HEAD"))) await git(repo, ["init", "--quiet"]);
  mkdirSync(join(shadow, "info"), { recursive: true });
  writeFileSync(join(shadow, "info", "attributes"), ATTRIBUTES);
  writeFileSync(join(shadow, "info", "exclude"), EXCLUDES);
  return repo;
}

// Stages the workspace as it is now, so the index always matches the files.
// Nested repos are left out: they belong to another git, and adding one
// records a gitlink, or fails outright when it has no commit yet. git lists
// an untracked nested repo as its folder with a trailing slash. The pathspecs
// go through a file because the workspace decides how many there are, and
// enough of them would overflow the argument list. A file desk can't read is
// left out, not fatal: one of them used to stop every checkpoint of the folder
// (A1-12). Returns those files.
async function stageAll(repo: Repo): Promise<string[]> {
  const pathspecFile = join(repo.shadow, "desk-pathspecs");
  // One listing for both kinds, told apart by -t's tags: "C" for a recorded
  // file that changed, "?" for an untracked one.
  const excludes = `--exclude-from=${join(repo.shadow, "info", "exclude")}`;
  const listing = await git(repo, ["ls-files", "-t", "--modified", "--others", excludes, "-z"]);
  const entries = listing.split("\0").filter((entry) => entry !== "");
  const modified = entries.filter((entry) => entry.startsWith("C ")).map((entry) => entry.slice(2));
  let untracked = entries.filter((entry) => entry.startsWith("? ")).map((entry) => entry.slice(2));

  // A recorded file that has since become a nested repo is still in the index,
  // so ls-files didn't list it as untracked. Dropping it, then listing again,
  // makes it show up like any other nested repo (or not at all when ignored).
  const nowNested = modified.filter((path) => existsSync(join(repo.workspace, path, ".git")));
  if (nowNested.length > 0) {
    writeFileSync(pathspecFile, nowNested.map((path) => `:(literal)${path}`).join("\0"));
    const fromFile = [`--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"];
    await git(repo, ["rm", "--cached", "-r", "--force", "--quiet", "--ignore-unmatch", ...fromFile]);
    untracked = (await git(repo, ["ls-files", "--others", excludes, "-z"])).split("\0");
  }

  const nestedRepos = untracked.filter((path) => path.endsWith("/"));
  const skipIgnored = IGNORED_FOLDERS.map((folder) => `:(exclude,glob)**/${folder}/**`);
  const skipNested = nestedRepos.map((path) => `:(exclude,literal)${path}`);
  const skipEnv = ":(exclude,glob,icase)**/.env*";
  const pathspecs = [".", ...skipIgnored, skipEnv, ...skipNested];
  writeFileSync(pathspecFile, pathspecs.join("\0"));
  const added = await runGit(repo, ["add", "--all", "--force", "--ignore-errors", `--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"]);
  if (added.code === 0) return [];
  // Which files git left out is read from git's index and the folder, never
  // from its words: a file name can hold a line break or an error's own text.
  const unstaged = await git(repo, ["ls-files", "-t", "--modified", "--others", excludes, "-z"]);
  const paths = unstaged.split("\0").filter((entry) => entry !== "").map((entry) => entry.slice(2));
  const unreadable = paths.filter((path) => !path.endsWith("/") && !inSkippedFolder(path) && !isEnvFile(path));
  if (unreadable.length === 0) throw new Error(`git add failed: ${added.stderr.trim()}`);
  return unreadable;
}

const inSkippedFolder = (path: string) => path.split("/").some((part) => IGNORED_FOLDERS.includes(part));

// Checkpoints made before A1-11 were all called "checkpoint", and the
// workspace's .gitignore decided what they held.
const CHECKPOINT_MESSAGE = "checkpoint (records git-ignored files)";

const splitNul = (text: string) => text.split("\0").filter((entry) => entry !== "");

// A checkpoint made before A1-11 never recorded what the workspace's .gitignore
// hid, so those files look created since and a rewind to it would delete them.
// For such a checkpoint they are treated as unrecorded, as they were then.
async function forgetHiddenByGitignore(repo: Repo, commit: string) {
  const ignored = splitNul(await git(repo, ["ls-files", "--cached", "--ignored", "--exclude-standard", "-z"]));
  if (ignored.length === 0) return;
  const message = (await git(repo, ["show", "--no-patch", "--format=%s", commit])).trim();
  if (message === CHECKPOINT_MESSAGE) return;
  const createdSince = new Set(splitNul(await git(repo, ["diff", "--cached", "--name-only", "--diff-filter=A", "--no-renames", "-z", commit, "--"])));
  const hidden = ignored.filter((path) => createdSince.has(path));
  if (hidden.length === 0) return;
  const pathspecFile = join(repo.shadow, "desk-pathspecs");
  writeFileSync(pathspecFile, hidden.map((path) => `:(literal)${path}`).join("\0"));
  await git(repo, ["rm", "--cached", "--quiet", `--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"]);
}

// files: what differs from the commit. unreadable: files stageAll left out,
// whose index entries are therefore old, not what the folder holds.
async function changed(repo: Repo, commit: string): Promise<{ files: string[]; unreadable: string[] }> {
  const unreadable = await stageAll(repo);
  await forgetHiddenByGitignore(repo, commit);
  const out = await git(repo, ["diff", "--cached", "--name-only", "--no-renames", "-z", commit, "--"]);
  return { files: splitNul(out), unreadable };
}

// The commit HEAD's branch points to, read from its ref file, or undefined
// before the first commit. Refs packed by an older desk's gc go through git.
async function headCommit(repo: Repo): Promise<string | undefined> {
  const branch = readFileSync(join(repo.shadow, "HEAD"), "utf8").trim().replace(/^ref: /, "");
  const refFile = join(repo.shadow, branch);
  if (existsSync(refFile)) return readFileSync(refFile, "utf8").trim();
  if (!existsSync(join(repo.shadow, "packed-refs"))) return undefined;
  return (await git(repo, ["rev-parse", "HEAD"])).trim();
}

// The last queued job per shadow repo; it never rejects, so a failed job
// doesn't fail the next one. One small entry per workspace ever used.
const queued = new Map<string, Promise<void>>();

// One git job at a time per shadow repo, in the order asked. A new thread's
// first snapshot runs in the background (postThread), so a step that needs a
// checkpoint, or the owner's rewind, waits for it instead of racing it on the
// index; and two threads on one workspace never race either.
async function oneAtATime<T>(workspace: string, deps: CheckpointDeps, job: () => Promise<T>): Promise<T> {
  const key = shadowDir(workspace, deps.storeRoot ?? defaultStoreRoot());
  const previous = queued.get(key) ?? Promise.resolve();
  const mine = previous.then(job);
  queued.set(key, mine.then(() => {}, () => {}));
  return mine;
}

// Records the workspace and returns the commit to rewind to later. When
// nothing changed since the last checkpoint, that checkpoint is returned and
// no commit is made. Only the very first commit may be empty, so there is
// always one to return.
export function snapshot(workspace: string, deps: CheckpointDeps = {}): Promise<string> {
  return oneAtATime(workspace, deps, () => commitAll(workspace, deps));
}

async function commitAll(workspace: string, deps: CheckpointDeps): Promise<string> {
  const repo = await open(workspace, deps);
  const unreadable = await stageAll(repo);
  if (unreadable.length > 0) deps.skipped?.(unreadable);
  const last = await headCommit(repo);
  const allowEmpty = last === undefined ? ["--allow-empty"] : [];
  // -uno: with nothing to commit, git skips listing untracked files for its message.
  const args = ["commit", "--quiet", "--no-verify", "--untracked-files=no", ...allowEmpty, "--message", CHECKPOINT_MESSAGE];
  const result = await runGit(repo, args);
  // git says "no changes added to commit" instead when a recorded file differs
  // from the index but nothing is staged: written after `add` by another
  // process, or a node_modules file an older desk recorded and add now skips.
  // Either way the staged tree is HEAD's, so the last checkpoint still holds.
  const stagedIsHead = /nothing to commit|no changes added to commit/.test(result.stdout);
  if (result.code === 1 && stagedIsHead && last !== undefined) return last;
  if (result.code !== 0) throw new Error(`git commit failed: ${(result.stderr || result.stdout).trim()}`);
  return (await headCommit(repo))!;
}

// The most paths unrecordedPaths lists. Past it YOLO's risk check asks before
// anything that could change one, rather than checking against a long list.
const MAX_UNRECORDED = 1000;

// Workspace-relative paths checkpoints don't keep, for YOLO's risk check
// (docs/spec/yolo.md, "What checkpoints don't record"): nested repos, which
// git lists as their folder, the workspace's own .git, and every folder
// IGNORED_FOLDERS skips, wherever it is. Those folders count too because they
// are skipped by name, so the model could put a file in a folder called
// `build` to keep it out of checkpoints and then delete it with no ask (A1-11).
// The workspace's own .gitignore doesn't count. Meant for right after a
// snapshot, when the index holds every file git records, so whatever it still
// calls untracked is never recorded.
export function unrecordedPaths(workspace: string, deps: CheckpointDeps = {}): Promise<string[] | "too many"> {
  return oneAtATime(workspace, deps, async () => {
    const repo = await open(workspace, deps);
    // Without --exclude-standard this lists ignored files too.
    const listing = await git(repo, ["ls-files", "--others", "--directory", "--no-empty-directory", "-z"]);
    const entries = listing.split("\0").filter((entry) => entry !== "").map((entry) => entry.replace(/\/$/, ""));
    const paths = [".git", ...entries];
    return paths.length > MAX_UNRECORDED ? "too many" : paths;
  });
}

// Workspace-relative paths that differ from the checkpoint: edited, created or deleted.
export function changedSince(workspace: string, commit: string, deps: CheckpointDeps = {}): Promise<string[]> {
  return oneAtATime(workspace, deps, async () => (await changed(await open(workspace, deps), commit)).files);
}

function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

// Files the checkpoint would create on, over or under something git never
// recorded: an ignored file, or a nested repo (listed as "dir/").
async function blockedByUnrecorded(repo: Repo, staged: string, commit: string): Promise<string[]> {
  const diff = ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", staged, commit, "--"];
  const added = (await git(repo, diff)).split("\0").filter((path) => path !== "");
  if (added.length === 0) return [];
  // Without --exclude-standard this lists ignored files too.
  const others = await git(repo, ["ls-files", "--others", "-z"]);
  const unrecorded = new Set(others.split("\0").filter((path) => path !== ""));
  const holdsUnrecorded = new Set<string>();
  for (const path of unrecorded) {
    const isNestedRepo = path.endsWith("/");
    const name = isNestedRepo ? path.slice(0, -1) : path;
    if (isNestedRepo) holdsUnrecorded.add(name);
    for (const dir of ancestors(name)) holdsUnrecorded.add(dir);
  }
  return added.filter((path) => {
    const fileThere = unrecorded.has(path);
    const folderThere = holdsUnrecorded.has(path);
    const insideUnrecorded = ancestors(path).some((dir) => unrecorded.has(dir) || unrecorded.has(`${dir}/`));
    return fileThere || folderThere || insideUnrecorded;
  });
}

// What a rewind did when it couldn't finish: the files now as the checkpoint
// had them, and the files still differing from it.
// mayHaveChanged: files may have changed even though none is confirmed restored.
export class IncompleteRewind extends Error {
  constructor(message: string, readonly restored: string[], readonly leftInPlace: string[], readonly mayHaveChanged = restored.length > 0) {
    super(message);
  }
}

// Puts every recorded file back as it was at the checkpoint and deletes files
// created since. Files git never recorded (nested repos, the workspace's own
// .git, desk's skipped folders) are left alone. Returns the paths it changed.
//
// read-tree replaces whatever stands where it writes a file: the one-tree
// --reset form always, and from git 2.34 the two-tree form too when that is an
// ignored file. So restore refuses itself, before changing anything, when an
// unrecorded file is in the way.
//
// Afterwards the workspace is compared with the checkpoint again, whatever
// git said (A1-9, A1-10): a file read-tree couldn't write, or one a still
// running command wrote again, is named, never reported as restored.
export function restore(workspace: string, commit: string, deps: CheckpointDeps = {}): Promise<string[]> {
  return oneAtATime(workspace, deps, () => restoreFiles(workspace, commit, deps));
}

async function restoreFiles(workspace: string, commit: string, deps: CheckpointDeps): Promise<string[]> {
  const repo = await open(workspace, deps);
  const { files } = await changed(repo, commit);
  const staged = (await git(repo, ["write-tree"])).trim();
  const blocked = await blockedByUnrecorded(repo, staged, commit);
  if (blocked.length > 0) {
    const reason = "ignored files or nested repos the checkpoint never recorded are in the way of";
    throw new Error(`can't rewind, nothing was changed: ${reason} ${blocked.join(", ")}`);
  }
  // The two-tree form also refuses, as a whole, to overwrite untracked files.
  const read = await runGit(repo, ["read-tree", "-m", "-u", staged, commit]);
  // read-tree has run, so whatever fails from here on is still a rewind that
  // changed files, and is reported as one (A1-10).
  let after: Awaited<ReturnType<typeof changed>>;
  try {
    after = await changed(repo, commit);
  } catch (err) {
    const message = `The rewind ran, but desk couldn't check what it restored: ${err instanceof Error ? err.message : err}`;
    throw new IncompleteRewind(message, [], files, files.length > 0);
  }
  // A file stageAll couldn't read keeps its index entry, which after read-tree
  // is the checkpoint's, so it would look restored whatever it holds (A1-9).
  const unconfirmed = after.unreadable.filter((path) => files.includes(path));
  const leftInPlace = [...new Set([...after.files, ...unconfirmed])];
  if (leftInPlace.length === 0) return files;
  const stillDiffering = new Set(leftInPlace);
  const restored = files.filter((path) => !stillDiffering.has(path));
  const why = read.code === 0 ? "git left them as they were" : read.stderr.trim();
  throw new IncompleteRewind(`The rewind restored ${restored.length} files and left ${leftInPlace.length} as they are, among them ${leftInPlace.slice(0, 5).join(", ")}: ${why}`, restored, leftInPlace);
}
