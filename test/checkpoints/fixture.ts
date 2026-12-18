import { afterAll, beforeAll } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnFn } from "../../src/checkpoints/git.ts";
import * as sandbox from "../../src/sandbox/index.ts";

// A checkpoint test's world: a temp folder stands in for HOME, so the real
// home is never touched, and each workspace is a new folder inside it.
export function useFakeHome() {
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-ckpt-fix-")));
  const savedHome = process.env.HOME;
  beforeAll(() => void (process.env.HOME = fakeHome));
  afterAll(() => {
    process.env.HOME = savedHome;
    rmSync(fakeHome, { recursive: true, force: true });
  });

  const plainSpawn: SpawnFn = (argv, _policy, options) =>
    spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
  const spawnFn = sandbox.sandboxAvailable() ? sandbox.sandboxedSpawn : plainSpawn;
  const deps = { spawn: spawnFn, storeRoot: join(fakeHome, ".desk-checkpoints") };

  let count = 0;
  function newWorkspace(): string {
    count++;
    const ws = join(fakeHome, `ws${count}`);
    mkdirSync(ws);
    return ws;
  }
  function write(ws: string, path: string, text: string) {
    mkdirSync(join(ws, path, ".."), { recursive: true });
    writeFileSync(join(ws, path), text);
  }
  const read = (ws: string, path: string) => readFileSync(join(ws, path), "utf8");

  return { deps, newWorkspace, write, read };
}
