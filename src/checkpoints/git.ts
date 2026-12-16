// Checkpoints: a shadow git repo per workspace records its files before a step
// runs, so the owner can rewind them. The repo lives in ~/.desk-checkpoints,
// outside the workspace and DESK_HOME, and git runs in the sandbox with only
// the workspace and the shadow repo writable. Nothing the owner's global git
// config or the workspace says can steer git.
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import type { SandboxPolicy } from "../types.ts";

// The signature of sandboxedSpawn in src/sandbox/ (package P).
export type SpawnFn = (
  argv: string[],
  policy: SandboxPolicy,
  options: { cwd: string; env: Record<string, string>; signal?: AbortSignal },
) => ChildProcess;

export type CheckpointDeps = { spawn?: SpawnFn; storeRoot?: string };

type Repo = { workspace: string; shadow: string; spawn: SpawnFn };

// info/attributes outranks every .gitattributes in the workspace. It turns off
// the transforms a workspace file could ask for: filters and diff or merge
// drivers (commands), and line-ending, $Id$ and encoding rewrites, which need
// no config and would make a restore differ from what was recorded.
const ATTRIBUTES = "* -filter -diff -merge -text -eol -ident -working-tree-encoding\n";
// A workspace .gitignore outranks info/exclude and could un-ignore these, so
// stageAll also leaves them out with pathspecs, which nothing can override.
const IGNORED_FOLDERS = ["node_modules", "dist", "build", ".venv"];
const EXCLUDES = IGNORED_FOLDERS.map((folder) => `${folder}/\n`).join("");

// git must never run outside the sandbox, so until src/sandbox/ is merged a
// caller has to pass the spawn function itself.
function sandboxMissing(): ChildProcess {
  throw new Error("checkpoints need sandboxedSpawn from src/sandbox/, which isn't merged yet");
}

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
const SYSTEM_PATH = "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";
let systemGit: string | undefined;

function gitBinary(workspace: string): string {
  if (systemGit === undefined) {
    const found = SYSTEM_PATH.split(":").map((dir) => join(dir, "git")).find((path) => existsSync(path));
    if (found === undefined) throw new Error(`checkpoints need git in ${SYSTEM_PATH}`);
    systemGit = realpathSync(found);
  }
  const fromWorkspace = relative(workspace, systemGit);
  const insideWorkspace = !fromWorkspace.startsWith("..") && !isAbsolute(fromWorkspace);
  if (insideWorkspace) throw new Error(`checkpoints refuse to run ${systemGit}, which is inside the workspace`);
  return systemGit;
}

async function git(repo: Repo, args: string[]): Promise<string> {
  const argv = [
    gitBinary(repo.workspace),
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "core.autocrlf=false",
    // A detached gc would outlive the call and the sandbox's cleanup.
    "-c", "gc.autoDetach=false",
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
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${Buffer.concat(stderr).toString("utf8").trim()}`);
  return Buffer.concat(stdout).toString("utf8");
}

async function open(workspace: string, deps: CheckpointDeps): Promise<Repo> {
  const storeRoot = deps.storeRoot ?? defaultStoreRoot();
  mkdirSync(storeRoot, { recursive: true, mode: 0o700 });
  const real = realpathSync(workspace);
  const shadow = shadowDir(real, realpathSync(storeRoot));
  mkdirSync(shadow, { recursive: true, mode: 0o700 });
  const repo = { workspace: real, shadow, spawn: deps.spawn ?? sandboxMissing };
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
// enough of them would overflow the argument list.
async function stageAll(repo: Repo): Promise<void> {
  const pathspecFile = join(repo.shadow, "desk-pathspecs");
  // A recorded file that has since become a nested repo is still in the index,
  // so ls-files wouldn't list it as untracked. Dropping it first makes it show
  // up like any other nested repo.
  const modified = await git(repo, ["ls-files", "--modified", "-z"]);
  const nowNested = modified.split("\0").filter((path) => path !== "" && existsSync(join(repo.workspace, path, ".git")));
  if (nowNested.length > 0) {
    writeFileSync(pathspecFile, nowNested.map((path) => `:(literal)${path}`).join("\0"));
    const fromFile = [`--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"];
    await git(repo, ["rm", "--cached", "-r", "--force", "--quiet", "--ignore-unmatch", ...fromFile]);
  }

  const untracked = await git(repo, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const nestedRepos = untracked.split("\0").filter((path) => path.endsWith("/"));
  const skipIgnored = IGNORED_FOLDERS.map((folder) => `:(exclude,glob)**/${folder}/**`);
  const skipNested = nestedRepos.map((path) => `:(exclude,literal)${path}`);
  const pathspecs = [".", ...skipIgnored, ...skipNested];
  writeFileSync(pathspecFile, pathspecs.join("\0"));
  await git(repo, ["add", "--all", `--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"]);
}

async function changed(repo: Repo, commit: string): Promise<string[]> {
  await stageAll(repo);
  const out = await git(repo, ["diff", "--cached", "--name-only", "--no-renames", "-z", commit, "--"]);
  return out.split("\0").filter((path) => path !== "");
}

// Records the workspace and returns the commit to rewind to later.
export async function snapshot(workspace: string, deps: CheckpointDeps = {}): Promise<string> {
  const repo = await open(workspace, deps);
  await stageAll(repo);
  await git(repo, ["commit", "--quiet", "--allow-empty", "--no-verify", "--message", "checkpoint"]);
  return (await git(repo, ["rev-parse", "HEAD"])).trim();
}

// Workspace-relative paths that differ from the checkpoint: edited, created or deleted.
export async function changedSince(workspace: string, commit: string, deps: CheckpointDeps = {}): Promise<string[]> {
  const repo = await open(workspace, deps);
  return changed(repo, commit);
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

// Puts every recorded file back as it was at the checkpoint and deletes files
// created since. Files git never recorded (ignored ones, nested repos, the
// workspace's own .git) are left alone. Returns the paths it changed.
//
// read-tree replaces whatever stands where it writes a file: the one-tree
// --reset form always, and from git 2.34 the two-tree form too when that is an
// ignored file, which a workspace .gitignore decides. So restore refuses
// itself, before changing anything, when an unrecorded file is in the way.
export async function restore(workspace: string, commit: string, deps: CheckpointDeps = {}): Promise<string[]> {
  const repo = await open(workspace, deps);
  const files = await changed(repo, commit);
  const staged = (await git(repo, ["write-tree"])).trim();
  const blocked = await blockedByUnrecorded(repo, staged, commit);
  if (blocked.length > 0) {
    const reason = "ignored files or nested repos the checkpoint never recorded are in the way of";
    throw new Error(`can't rewind, nothing was changed: ${reason} ${blocked.join(", ")}`);
  }
  // The two-tree form also refuses, as a whole, to overwrite untracked files.
  await git(repo, ["read-tree", "-m", "-u", staged, commit]);
  return files;
}
