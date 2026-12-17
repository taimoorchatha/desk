import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot, type SpawnFn, unrecordedPaths } from "../../src/checkpoints/git.ts";
import * as sandbox from "../../src/sandbox/index.ts";

// What checkpoints don't keep (docs/spec/yolo.md), listed for YOLO's risk
// check. A temp folder stands in for HOME; the real home is never touched.
const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-unrecorded-home-")));
const storeRoot = join(fakeHome, ".desk-checkpoints");
const savedHome = process.env.HOME;
beforeAll(() => void (process.env.HOME = fakeHome));
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});

const plainSpawn: SpawnFn = (argv, _policy, options) =>
  spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
const deps = { spawn: sandbox.sandboxAvailable() ? sandbox.sandboxedSpawn : plainSpawn, storeRoot };

function workspaceWith(files: Record<string, string>, folders: string[] = []): string {
  const ws = realpathSync(mkdtempSync(join(fakeHome, "ws-")));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(ws, path, ".."), { recursive: true });
    writeFileSync(join(ws, path), text);
  }
  for (const folder of folders) mkdirSync(join(ws, folder), { recursive: true });
  return ws;
}

// git knows a nested repo by what its .git folder holds, so it is made by git.
function gitInit(folder: string) {
  const env = { PATH: process.env.PATH ?? "", HOME: fakeHome, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  expect(Bun.spawnSync(["git", "init", "--quiet"], { cwd: folder, env }).exitCode).toBe(0);
}

test("ignored files and folders, nested repos and .git are listed; recorded files and rebuilt folders aren't", async () => {
  const ws = workspaceWith(
    {
      ".gitignore": "data/\n*.log\nsrc/gen/\ndist/\n",
      "src/app.ts": "app",
      "src/gen/out.ts": "generated",
      "data/db.sqlite": "rows",
      "debug.log": "log",
      "nested/a.txt": "a",
      "node_modules/x/index.js": "x",
      "dist/app.js": "built",
      "lib/index.ts": "lib",
      "lib/node_modules/y/index.js": "y",
    },
    ["empty"],
  );
  gitInit(join(ws, "nested"));
  await snapshot(ws, deps);
  const paths = await unrecordedPaths(ws, deps);
  expect(Array.isArray(paths) ? paths.toSorted() : paths).toEqual([".git", "data", "debug.log", "nested", "src/gen"]);
});

test("past 1,000 entries the list gives up", async () => {
  const files: Record<string, string> = { ".gitignore": "*.tmp\n", "keep.txt": "k" };
  for (let index = 0; index < 1000; index++) files[`f${index}.tmp`] = "t";
  const ws = workspaceWith(files);
  await snapshot(ws, deps);
  expect(await unrecordedPaths(ws, deps)).toBe("too many");
  rmSync(join(ws, "f0.tmp"));
  expect(await unrecordedPaths(ws, deps)).toHaveLength(1000);
});
