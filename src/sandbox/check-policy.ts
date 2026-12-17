// The sandbox for quality checks, and the one way a check starts a process.
// A check runs code the model may have written (its tests, an eslint config,
// a bunfig preload), so it gets less than run_command does: the workspace is
// read-only, there is no network, and it writes only two folders of its own.
// See docs/spec/quality.md, "The sandbox for checks".
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { realish, swappedFolder } from "../tools/paths.ts";
import type { SandboxPolicy } from "../types.ts";
import { hiddenPaths, isSecretEnvName, killTree, protectedPaths, readablePaths, sandboxedSpawn, workspaceProblem } from "./index.ts";

// Run and check ids become folder names, so neither may hold a slash or a dot.
const FOLDER_PART = /^[A-Za-z0-9_-]{1,64}$/;
// A check that prints without end costs this much memory per stream, no more.
// The parsers refuse output that was cut, which never starts a fix round.
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const PIPE_WAIT_MS = 1000;

// The two folders a check may write. The run folder is this run's alone, so
// two chats' checks in one workspace never share a reporter file; the caller
// deletes it afterwards. The cache folder is kept per workspace and check,
// for build caches such as CARGO_TARGET_DIR.
//
// macOS lets a check remove its own folder and leave a link at that path, so
// the folder's own name is never resolved: only the temp folder above it is,
// and whatever sits at the path that isn't a real folder is removed.
export function checkFolders(workspace: string, run: string, check: string): { runTmp: string; cacheDir: string } {
  const isNamedSafely = FOLDER_PART.test(run) && FOLDER_PART.test(check);
  if (!isNamedSafely) throw new Error(`run ${run} or check ${check} can't name a folder`);
  const workspaceId = createHash("sha1").update(realish(workspace)).digest("hex");
  const temp = realpathSync(tmpdir());
  const runTmp = join(temp, `desk-check-${run}-${check}`);
  const cacheDir = join(temp, `desk-check-cache-${workspaceId}-${check}`);
  for (const folder of [runTmp, cacheDir]) {
    const isRealFolder = lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() === true;
    if (!isRealFolder) rmSync(folder, { force: true });
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }
  return { runTmp, cacheDir };
}

// A folder swapped since checkFolders made it is refused, not followed. The
// policy then names the path as given, which a link put there later doesn't
// match: seatbelt's rules are about the real path a file is reached by.
function ownFolder(folder: string): string {
  if (swappedFolder(folder)) throw new Error(`the check's folder ${folder} was removed or swapped for a link`);
  return folder;
}

// bwrap hides .env files only at the top of policy.workspace, which for a
// check is its run folder. So the real workspace's are hidden by path, at
// both ends of a link, as hiddenPaths does.
function secretEnvFiles(workspace: string): string[] {
  const names = readdirSync(workspace).filter(isSecretEnvName);
  const files = names.map((name) => join(workspace, name)).filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  return [...new Set(files.flatMap((path) => [path, realish(path)]))];
}

// `workspace` must be the chat's stored folder, which is a real path: one
// that became a link since is refused, as run_command refuses it.
export function checkPolicy(workspace: string, runTmp: string, cacheDir: string): SandboxPolicy {
  const swapped = swappedFolder(workspace);
  if (swapped) throw new Error(swapped);
  const policy: SandboxPolicy = {
    // Both sandboxes let a command write policy.workspace, so that is the run
    // folder. The real workspace is only in `readable`, which neither lets a
    // command write.
    workspace: ownFolder(runTmp),
    writable: [ownFolder(cacheDir)],
    readable: [...readablePaths(), workspace],
    hidden: [...hiddenPaths(), ...secretEnvFiles(workspace)],
    protected: protectedPaths(),
    network: false,
  };
  // The same refusals as defaultPolicy: listing home as readable would open
  // all of it.
  for (const folder of [workspace, policy.workspace, ...policy.writable]) {
    const problem = workspaceProblem(folder);
    if (problem) throw new Error(problem);
  }
  return policy;
}

function collect(stream: Readable): () => string {
  const chunks: Buffer[] = [];
  let bytes = 0;
  stream.on("data", (chunk: Buffer) => {
    // Even an empty view of a chunk would keep all of its bytes alive.
    if (bytes >= MAX_OUTPUT_BYTES) return;
    const kept = chunk.subarray(0, MAX_OUTPUT_BYTES - bytes);
    chunks.push(kept);
    bytes += kept.length;
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

export type CheckRun = { stdout: string; stderr: string; code: number | null; timedOut: boolean };

// Runs one command of a check under its policy and waits for it. At
// `deadline` (a time in ms) or when the signal fires, it is killed with
// everything it started.
export async function spawnCheck(
  argv: string[],
  policy: SandboxPolicy,
  opts: { cwd: string; env: Record<string, string>; deadline: number; signal?: AbortSignal },
): Promise<CheckRun> {
  const child = sandboxedSpawn(argv, policy, { cwd: opts.cwd, env: opts.env, signal: opts.signal });
  const stdout = collect(child.stdout!);
  const stderr = collect(child.stderr!);
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("exit", resolve);
    child.once("error", reject);
  });
  const pipesClosed = new Promise((resolve) => child.once("close", resolve));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid !== undefined) killTree(child.pid);
  }, Math.max(opts.deadline - Date.now(), 0));
  try {
    const code = await exited;
    // A process the check left running can hold the pipes open after it exits.
    await Promise.race([pipesClosed, Bun.sleep(PIPE_WAIT_MS)]);
    return { stdout: stdout(), stderr: stderr(), code, timedOut };
  } finally {
    clearTimeout(timer);
    child.stdout!.destroy();
    child.stderr!.destroy();
  }
}
