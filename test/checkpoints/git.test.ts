import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { changedSince, defaultStoreRoot, restore, shadowDir, snapshot, type SpawnFn } from "../../src/checkpoints/git.ts";
import { config } from "../../src/config.ts";
import * as sandbox from "../../src/sandbox/index.ts";
import type { SandboxPolicy } from "../../src/types.ts";

// Everything lives under a temp folder that stands in for HOME; the real home is never touched.
const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-ckpt-home-")));
const storeRoot = join(fakeHome, ".desk-checkpoints");
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = fakeHome;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});

const plainSpawn: SpawnFn = (argv, _policy, options) =>
  spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
const testSpawn: SpawnFn = sandbox.sandboxAvailable() ? sandbox.sandboxedSpawn : plainSpawn;

let workspaceCount = 0;
function newWorkspace(): string {
  workspaceCount++;
  const ws = join(fakeHome, `ws${workspaceCount}`);
  mkdirSync(ws);
  return ws;
}

function write(ws: string, path: string, text: string) {
  mkdirSync(join(ws, path, ".."), { recursive: true });
  writeFileSync(join(ws, path), text);
}

const read = (ws: string, path: string) => readFileSync(join(ws, path), "utf8");
const deps = { spawn: testSpawn, storeRoot };

test("the shadow repo is outside the workspace and DESK_HOME, named by the workspace's sha1", () => {
  const ws = newWorkspace();
  const sha1 = new Bun.CryptoHasher("sha1").update(realpathSync(ws)).digest("hex");
  expect(shadowDir(ws, storeRoot)).toBe(join(storeRoot, sha1));
  expect(relative(ws, shadowDir(ws, storeRoot)).startsWith("..")).toBe(true);
  expect(defaultStoreRoot().endsWith("/.desk-checkpoints")).toBe(true);
  expect(relative(config.home, defaultStoreRoot()).startsWith("..")).toBe(true);
});

test("git runs with only the workspace and the shadow repo writable, no network and a clean environment", async () => {
  const ws = newWorkspace();
  const calls: { argv: string[]; policy: SandboxPolicy; env: Record<string, string> }[] = [];
  const recording: SpawnFn = (argv, policy, options) => {
    calls.push({ argv, policy, env: options.env });
    return testSpawn(argv, policy, options);
  };
  await snapshot(ws, { spawn: recording, storeRoot });

  const shadow = shadowDir(ws, storeRoot);
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(call.policy).toEqual({ workspace: realpathSync(ws), writable: [shadow], readable: [], hidden: [], protected: [], network: false, readEnvFiles: true });
    expect(Object.keys(call.env).sort()).toEqual(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_DIR", "GIT_WORK_TREE", "PATH"]);
    expect(call.env.GIT_DIR).toBe(shadow);
    expect(call.env.PATH).toBe("/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin");
    expect(call.argv[0]!.startsWith("/")).toBe(true);
    expect(call.argv).toContain("core.hooksPath=/dev/null");
  }
});

test("a git planted in the workspace on desk's PATH never runs", async () => {
  const ws = newWorkspace();
  const marker = join(fakeHome, "planted-git-ran");
  write(ws, "node_modules/.bin/git", `#!/bin/sh\necho ran >> ${marker}\nexit 1\n`);
  chmodSync(join(ws, "node_modules/.bin/git"), 0o755);
  write(ws, "a.txt", "one\n");
  // bun run puts node_modules/.bin first on PATH.
  const originalPath = process.env.PATH;
  process.env.PATH = `${join(ws, "node_modules/.bin")}:${originalPath}`;
  try {
    const commit = await snapshot(ws, deps);
    write(ws, "a.txt", "two\n");
    await restore(ws, commit, deps);
  } finally {
    process.env.PATH = originalPath;
  }
  expect(existsSync(marker)).toBe(false);
  expect(read(ws, "a.txt")).toBe("one\n");
});

// The shadow repo is under a hidden path (~/.desk-checkpoints), which a
// model command's policy would refuse as a writable folder.
test.skipIf(!sandbox.sandboxAvailable())("without a spawn function git runs through sandboxedSpawn", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  const watched = spyOn(sandbox, "sandboxedSpawn");
  try {
    const commit = await snapshot(ws, { storeRoot });
    write(ws, "a.txt", "two\n");
    expect(await restore(ws, commit, { storeRoot })).toEqual(["a.txt"]);
    expect(read(ws, "a.txt")).toBe("one\n");
    expect(watched).toHaveBeenCalled();
    expect(sandbox.hiddenPaths()).toContain(storeRoot);
  } finally {
    watched.mockRestore();
  }
});

test("an edit, a new file and a deleted file are all restored", async () => {
  const ws = newWorkspace();
  write(ws, "edited.txt", "before\n");
  write(ws, "deleted.txt", "keep me\n");
  write(ws, "same.txt", "unchanged\n");
  const commit = await snapshot(ws, deps);

  write(ws, "edited.txt", "after\n");
  rmSync(join(ws, "deleted.txt"));
  write(ws, "new/dir/created.txt", "new\n");
  expect(await changedSince(ws, commit, deps)).toEqual(["deleted.txt", "edited.txt", "new/dir/created.txt"]);

  expect(await restore(ws, commit, deps)).toEqual(["deleted.txt", "edited.txt", "new/dir/created.txt"]);
  expect(read(ws, "edited.txt")).toBe("before\n");
  expect(read(ws, "deleted.txt")).toBe("keep me\n");
  expect(read(ws, "same.txt")).toBe("unchanged\n");
  expect(existsSync(join(ws, "new"))).toBe(false);
  expect(await changedSince(ws, commit, deps)).toEqual([]);
});

test("each snapshot is its own checkpoint", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  const first = await snapshot(ws, deps);
  write(ws, "a.txt", "two\n");
  const second = await snapshot(ws, deps);
  write(ws, "a.txt", "three\n");

  await restore(ws, second, deps);
  expect(read(ws, "a.txt")).toBe("two\n");
  await restore(ws, first, deps);
  expect(read(ws, "a.txt")).toBe("one\n");
});

test("the owner's global git config (hooks, fsmonitor, autocrlf) can't steer checkpoint git", async () => {
  const ws = newWorkspace();
  const marker = join(fakeHome, "hook-ran");
  const hooks = join(fakeHome, "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const hook of ["pre-commit", "post-commit", "post-checkout", "reference-transaction", "fsmonitor"]) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\necho ${hook} >> ${marker}\nexit 1\n`);
    chmodSync(join(hooks, hook), 0o755);
  }
  const gitconfig = `[core]\n\thooksPath = ${hooks}\n\tfsmonitor = ${join(hooks, "fsmonitor")}\n\tautocrlf = true\n`;
  writeFileSync(join(fakeHome, ".gitconfig"), gitconfig);
  // As if git could find the owner's ~/.gitconfig through HOME.
  const withHome: SpawnFn = (argv, policy, options) => testSpawn(argv, policy, { ...options, env: { ...options.env, HOME: fakeHome } });

  write(ws, "a.txt", "one\ntwo\n");
  const commit = await snapshot(ws, { spawn: withHome, storeRoot });
  write(ws, "a.txt", "changed\n");
  await restore(ws, commit, { spawn: withHome, storeRoot });

  expect(existsSync(marker)).toBe(false);
  expect(read(ws, "a.txt")).toBe("one\ntwo\n");
});

// Runs the workspace's own git, kept away from any real git config.
function workspaceGit(ws: string, args: string[]): string {
  const env = { PATH: process.env.PATH ?? "", HOME: fakeHome, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: ws, env });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

test("ignored folders are neither listed nor restored", async () => {
  const ws = newWorkspace();
  write(ws, "kept.txt", "one\n");
  for (const folder of ["node_modules", "dist", "build", ".venv"]) write(ws, `${folder}/x`, "before\n");
  const commit = await snapshot(ws, deps);

  for (const folder of ["node_modules", "dist", "build", ".venv"]) {
    write(ws, `${folder}/x`, "after\n");
    write(ws, `${folder}/new`, "new\n");
  }
  expect(await changedSince(ws, commit, deps)).toEqual([]);
  await restore(ws, commit, deps);
  for (const folder of ["node_modules", "dist", "build", ".venv"]) {
    expect(read(ws, `${folder}/x`)).toBe("after\n");
    expect(read(ws, `${folder}/new`)).toBe("new\n");
  }
});

test("a workspace .gitignore can't un-ignore the required folders", async () => {
  const ws = newWorkspace();
  write(ws, ".gitignore", "!node_modules/\n!dist/\n!build/\n!.venv/\n");
  const commit = await snapshot(ws, deps);

  const installed = ["node_modules/pkg/index.js", "dist/app.js", "build/out.o", ".venv/bin/python", "sub/node_modules/x.js"];
  for (const path of installed) write(ws, path, "installed\n");
  expect(await changedSince(ws, commit, deps)).toEqual([]);
  expect(await restore(ws, commit, deps)).toEqual([]);
  for (const path of installed) expect(read(ws, path)).toBe("installed\n");
});

test("the workspace's own git repo and nested repos are untouched", async () => {
  const ws = newWorkspace();
  workspaceGit(ws, ["init", "--quiet"]);
  write(ws, "own.txt", "one\n");
  workspaceGit(ws, ["add", "own.txt"]);
  workspaceGit(ws, ["commit", "--quiet", "-m", "first"]);
  // A nested repo with no commit yet makes a plain `git add --all` fail.
  write(ws, "empty-repo/file.txt", "inside\n");
  workspaceGit(join(ws, "empty-repo"), ["init", "--quiet"]);
  const commit = await snapshot(ws, deps);

  write(ws, "own.txt", "two\n");
  workspaceGit(ws, ["commit", "--quiet", "-am", "second"]);
  const head = workspaceGit(ws, ["rev-parse", "HEAD"]);
  write(ws, "later-repo/file.txt", "inside\n");
  workspaceGit(join(ws, "later-repo"), ["init", "--quiet"]);
  write(ws, "empty-repo/file.txt", "changed\n");

  expect(await restore(ws, commit, deps)).toEqual(["own.txt"]);
  expect(read(ws, "own.txt")).toBe("one\n");
  expect(workspaceGit(ws, ["rev-parse", "HEAD"])).toBe(head);
  expect(read(ws, "later-repo/file.txt")).toBe("inside\n");
  expect(read(ws, "empty-repo/file.txt")).toBe("changed\n");
});

// Lists a checkpoint's recorded entries as "<mode> <path>".
function recorded(ws: string, commit: string): string[] {
  const env = { GIT_DIR: shadowDir(ws, storeRoot), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const result = Bun.spawnSync(["git", "ls-tree", "-r", commit], { env });
  const lines = result.stdout.toString().trim().split("\n");
  return lines.map((line) => `${line.split(" ")[0]} ${line.split("\t")[1]}`);
}

test("a recorded file that becomes a nested repo is left out, with or without a commit", async () => {
  const ws = newWorkspace();
  write(ws, "notes.md", "plain file\n");
  write(ws, "kept.txt", "one\n");
  const first = await snapshot(ws, deps);

  rmSync(join(ws, "notes.md"));
  write(ws, "notes.md/inside.txt", "inside\n");
  workspaceGit(join(ws, "notes.md"), ["init", "--quiet"]);
  const second = await snapshot(ws, deps);
  expect(recorded(ws, second)).toEqual(["100644 kept.txt"]);

  workspaceGit(join(ws, "notes.md"), ["add", "inside.txt"]);
  workspaceGit(join(ws, "notes.md"), ["commit", "--quiet", "-m", "first"]);
  const third = await snapshot(ws, deps);
  expect(recorded(ws, third)).toEqual(["100644 kept.txt"]);
  expect(await changedSince(ws, first, deps)).toEqual(["notes.md"]);
});

test("restore refuses, changing nothing, when an ignored folder is where a file was", async () => {
  const ws = newWorkspace();
  write(ws, "build", "a file once\n");
  write(ws, "a.txt", "one\n");
  const commit = await snapshot(ws, deps);

  rmSync(join(ws, "build"));
  write(ws, "build/out.bin", "ignored output\n");
  write(ws, "a.txt", "two\n");
  await expect(restore(ws, commit, deps)).rejects.toThrow("nothing was changed: ignored files or nested repos the checkpoint never recorded are in the way of build");
  expect(read(ws, "build/out.bin")).toBe("ignored output\n");
  expect(read(ws, "a.txt")).toBe("two\n");
});

test("restore refuses, changing nothing, when a nested repo is where a file was, even an ignored one", async () => {
  const ws = newWorkspace();
  // Matches only a folder, so the file vendor is still recorded.
  write(ws, ".gitignore", "vendor/\n");
  write(ws, "vendor", "a file once\n");
  write(ws, "a.txt", "one\n");
  const commit = await snapshot(ws, deps);

  rmSync(join(ws, "vendor"));
  write(ws, "vendor/precious.txt", "precious\n");
  workspaceGit(join(ws, "vendor"), ["init", "--quiet"]);
  workspaceGit(join(ws, "vendor"), ["add", "precious.txt"]);
  workspaceGit(join(ws, "vendor"), ["commit", "--quiet", "-m", "first"]);
  write(ws, "a.txt", "two\n");
  await expect(restore(ws, commit, deps)).rejects.toThrow("in the way of vendor");
  expect(read(ws, "vendor/precious.txt")).toBe("precious\n");
  expect(workspaceGit(join(ws, "vendor"), ["log", "--format=%s"])).toBe("first");
  expect(read(ws, "a.txt")).toBe("two\n");
});

test("restore refuses to write a recorded file into what is now an ignored nested repo", async () => {
  const ws = newWorkspace();
  write(ws, "lib/util.js", "recorded\n");
  const commit = await snapshot(ws, deps);

  rmSync(join(ws, "lib"), { recursive: true });
  expect(await changedSince(ws, commit, deps)).toEqual(["lib/util.js"]);
  write(ws, ".gitignore", "lib/\n");
  write(ws, "lib/util.js", "the nested repo's own\n");
  workspaceGit(join(ws, "lib"), ["init", "--quiet"]);
  await expect(restore(ws, commit, deps)).rejects.toThrow("in the way of lib/util.js");
  expect(read(ws, "lib/util.js")).toBe("the nested repo's own\n");
});

test("nested repos never reach git's argument list, so their number can't overflow it", async () => {
  const ws = newWorkspace();
  for (const name of ["repo-a", "repo-b", "repo-c"]) {
    write(ws, `${name}/file.txt`, "inside\n");
    workspaceGit(join(ws, name), ["init", "--quiet"]);
  }
  const argvs: string[][] = [];
  const recording: SpawnFn = (argv, policy, options) => {
    argvs.push(argv);
    return testSpawn(argv, policy, options);
  };
  write(ws, "a.txt", "one\n");
  const commit = await snapshot(ws, { spawn: recording, storeRoot });
  write(ws, "a.txt", "two\n");
  expect(await changedSince(ws, commit, { spawn: recording, storeRoot })).toEqual(["a.txt"]);
  expect(argvs.flat().filter((arg) => arg.includes("repo-"))).toEqual([]);
});

test("a malicious .gitattributes or hooks folder in the workspace changes nothing", async () => {
  const ws = newWorkspace();
  const marker = join(fakeHome, "workspace-hook-ran");
  write(ws, ".gitattributes", "* filter=lfs eol=crlf ident working-tree-encoding=UTF-16\n");
  write(ws, "a.txt", "one\n$Id$\n");
  for (const hook of ["pre-commit", "post-commit", "post-checkout"]) {
    write(ws, `.git/hooks/${hook}`, `#!/bin/sh\necho ${hook} >> ${marker}\nexit 1\n`);
    chmodSync(join(ws, ".git/hooks", hook), 0o755);
  }
  const commit = await snapshot(ws, deps);

  write(ws, "a.txt", "changed\n");
  await restore(ws, commit, deps);
  expect(read(ws, "a.txt")).toBe("one\n$Id$\n");
  expect(read(ws, ".gitattributes")).toBe("* filter=lfs eol=crlf ident working-tree-encoding=UTF-16\n");
  expect(existsSync(marker)).toBe(false);
});

function countCommits(ws: string): number {
  const env = { GIT_DIR: shadowDir(ws, storeRoot), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  return Number(Bun.spawnSync(["git", "rev-list", "--count", "HEAD"], { env }).stdout.toString().trim());
}

test("an unchanged workspace makes no new commit and gets the previous checkpoint back", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  const first = await snapshot(ws, deps);
  expect(await snapshot(ws, deps)).toBe(first);
  expect(countCommits(ws)).toBe(1);

  write(ws, "a.txt", "two\n");
  const second = await snapshot(ws, deps);
  expect(second).not.toBe(first);
  expect(await snapshot(ws, deps)).toBe(second);
  expect(countCommits(ws)).toBe(2);
});

test("an empty workspace still gets a first checkpoint, and keeps it", async () => {
  const ws = newWorkspace();
  const first = await snapshot(ws, deps);
  expect(first).toMatch(/^[0-9a-f]{40}$/);
  expect(await snapshot(ws, deps)).toBe(first);
  write(ws, "a.txt", "one\n");
  expect(await restore(ws, first, deps)).toEqual(["a.txt"]);
  expect(existsSync(join(ws, "a.txt"))).toBe(false);
});

test("a snapshot after the first makes 3 git calls, changed or not, with gc off", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  await snapshot(ws, deps);
  const argvs: string[][] = [];
  const recording: SpawnFn = (argv, policy, options) => {
    argvs.push(argv);
    return testSpawn(argv, policy, options);
  };
  write(ws, "a.txt", "two\n");
  await snapshot(ws, { spawn: recording, storeRoot });
  expect(argvs).toHaveLength(3);
  await snapshot(ws, { spawn: recording, storeRoot });
  expect(argvs).toHaveLength(6);
  for (const argv of argvs) expect(argv).toContain("gc.auto=0");
});

test("refs an older gc packed are still found", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  const first = await snapshot(ws, deps);
  const env = { GIT_DIR: shadowDir(ws, storeRoot), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  Bun.spawnSync(["git", "pack-refs", "--all", "--prune"], { env });
  const branch = readFileSync(join(env.GIT_DIR, "HEAD"), "utf8").trim().replace("ref: ", "");
  expect(existsSync(join(env.GIT_DIR, branch))).toBe(false);
  expect(await snapshot(ws, deps)).toBe(first);
  write(ws, "a.txt", "two\n");
  const second = await snapshot(ws, deps);
  expect(await restore(ws, first, deps)).toEqual(["a.txt"]);
  expect(await snapshot(ws, deps)).not.toBe(second);
});

test("git jobs on one workspace run one at a time, in order; a snapshot during another waits, then snapshots once", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  const log: string[] = [];
  const labelled = (label: string): SpawnFn => (argv, policy, options) => {
    const child = testSpawn(argv, policy, options);
    log.push(`${label} start`);
    child.once("close", () => log.push(`${label} end`));
    return child;
  };
  const first = snapshot(ws, { spawn: labelled("first"), storeRoot });
  const second = snapshot(ws, { spawn: labelled("second"), storeRoot });
  const changes = changedSince(ws, await first, { spawn: labelled("changes"), storeRoot });
  expect(await second).toBe(await first);
  expect(await changes).toEqual([]);

  const order = log.map((entry) => entry.split(" ")[0]);
  expect(order).toEqual([...Array(8).fill("first"), ...Array(6).fill("second"), ...Array(8).fill("changes")]);
  expect(countCommits(ws)).toBe(1);
});

test("a failed git job doesn't fail the next one", async () => {
  const ws = newWorkspace();
  const broken: SpawnFn = () => {
    throw new Error("no git");
  };
  const failed = snapshot(ws, { spawn: broken, storeRoot });
  const next = snapshot(ws, deps);
  await expect(failed).rejects.toThrow("no git");
  expect(await next).toMatch(/^[0-9a-f]{40}$/);
});

test("a recorded file written between add and commit, with nothing staged, returns the last checkpoint", async () => {
  const ws = newWorkspace();
  write(ws, "app.log", "start\n");
  const first = await snapshot(ws, deps);
  // Stands in for another process writing the file just before git commit runs.
  const writeFirst: SpawnFn = (argv, policy, options) => {
    if (argv.includes("commit")) write(ws, "app.log", "later\n");
    return testSpawn(argv, policy, options);
  };
  expect(await snapshot(ws, { spawn: writeFirst, storeRoot })).toBe(first);
});

test("an edited node_modules file an older desk recorded doesn't fail the snapshot", async () => {
  const ws = newWorkspace();
  write(ws, "node_modules/x.js", "one\n");
  await snapshot(ws, deps);
  const env = { GIT_DIR: shadowDir(ws, storeRoot), GIT_WORK_TREE: ws, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  Bun.spawnSync(["git", "add", "-f", "node_modules/x.js"], { env, cwd: ws });
  Bun.spawnSync(["git", "-c", "user.name=d", "-c", "user.email=d@l", "commit", "-q", "-m", "legacy"], { env, cwd: ws });
  const legacy = Bun.spawnSync(["git", "rev-parse", "HEAD"], { env, cwd: ws }).stdout.toString().trim();
  write(ws, "node_modules/x.js", "two\n");
  expect(await snapshot(ws, deps)).toBe(legacy);
  expect(await snapshot(ws, deps)).toBe(legacy);
});

// docs/security/audit.md A1-23: the stored path is a real path, so a chat
// folder that became a link, or sits under one, is refused, not followed.
test("a workspace that became a link, or moved under one, is refused and its target left alone", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  const commit = await snapshot(ws, deps);
  const other = newWorkspace();
  write(other, "a.txt", "someone else's\n");
  renameSync(ws, `${ws}.old`);
  symlinkSync(other, ws);
  const refusal = `${ws} now leads to ${other}, so checkpoints won't follow it`;
  await expect(snapshot(ws, deps)).rejects.toThrow(refusal);
  await expect(changedSince(ws, commit, deps)).rejects.toThrow(refusal);
  await expect(restore(ws, commit, deps)).rejects.toThrow(refusal);
  expect(read(other, "a.txt")).toBe("someone else's\n");
  expect(existsSync(shadowDir(other, storeRoot))).toBe(false);

  const parent = newWorkspace();
  mkdirSync(join(parent, "inner"));
  const linked = `${parent}-link`;
  symlinkSync(parent, linked);
  const under = join(linked, "inner");
  await expect(snapshot(under, deps)).rejects.toThrow(`${under} now leads to ${join(parent, "inner")}, so checkpoints won't follow it`);
});

// Behind the Xcode shim every call needs a cache file the sandbox won't let
// git make (CI's macOS runner, a fresh login), so desk runs the real git.
test.skipIf(process.platform !== "darwin")("on macOS git runs from the developer folder, not the /usr/bin shim", async () => {
  const ws = newWorkspace();
  const binaries: string[] = [];
  const recording: SpawnFn = (argv, policy, options) => {
    binaries.push(argv[0]!);
    return testSpawn(argv, policy, options);
  };
  await snapshot(ws, { spawn: recording, storeRoot });
  const developerDir = Bun.spawnSync(["/usr/bin/xcode-select", "-p"]).stdout.toString().trim();
  expect(binaries.length).toBeGreaterThan(0);
  for (const binary of binaries) expect(binary).toBe(realpathSync(join(developerDir, "usr/bin/git")));
});
