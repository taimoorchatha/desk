import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { changedSince, restore, shadowDir, snapshot } from "../../src/checkpoints/git.ts";
import { useFakeHome } from "./fixture.ts";

const { deps, newWorkspace, write, read } = useFakeHome();

// A1-11: the model can write .gitignore, so it must not decide what a
// checkpoint covers. Before the fix, `*` hid every file from rewind.
test("a .gitignore that ignores everything doesn't hide files from checkpoints or rewind", async () => {
  const ws = newWorkspace();
  write(ws, ".gitignore", "*\n");
  write(ws, "src/app.ts", "one\n");
  write(ws, "secrets.env", "k=1\n");
  const commit = await snapshot(ws, deps);

  write(ws, "src/app.ts", "two\n");
  write(ws, "new.ts", "new\n");
  expect(await changedSince(ws, commit, deps)).toEqual(["new.ts", "src/app.ts"]);
  expect(await restore(ws, commit, deps)).toEqual(["new.ts", "src/app.ts"]);
  expect(read(ws, "src/app.ts")).toBe("one\n");
});

test("a file the .gitignore was added to hide after it was recorded is still rewound", async () => {
  const ws = newWorkspace();
  write(ws, "data/db.txt", "before\n");
  const commit = await snapshot(ws, deps);

  write(ws, ".gitignore", "data/\n");
  write(ws, "data/db.txt", "after\n");
  write(ws, "data/extra.txt", "extra\n");
  expect(await restore(ws, commit, deps)).toEqual([".gitignore", "data/db.txt", "data/extra.txt"]);
  expect(read(ws, "data/db.txt")).toBe("before\n");
});

test("desk's own skip list still holds when the workspace ignores it, or nothing", async () => {
  const ws = newWorkspace();
  write(ws, ".gitignore", "!node_modules/\n");
  const commit = await snapshot(ws, deps);
  write(ws, "node_modules/pkg/index.js", "installed\n");
  expect(await changedSince(ws, commit, deps)).toEqual([]);
});

// The sandbox refuses writes to every .env* file, so one that was recorded
// could never be restored: every rewind after the owner edited it failed.
test("a .env the owner edits after the checkpoint is neither listed nor in the way of a rewind", async () => {
  const ws = newWorkspace();
  write(ws, ".gitignore", ".env\n");
  write(ws, ".env", "API_KEY=one\n");
  write(ws, "sub/.ENV.local", "k=1\n");
  write(ws, ".env.example", "API_KEY=\n");
  write(ws, "py/.env/lib/pkg.py", "venv file\n");
  write(ws, "a.txt", "before\n");
  const commit = await snapshot(ws, deps);

  write(ws, ".env", "API_KEY=one\nNEW_KEY=two\n");
  write(ws, "sub/.ENV.local", "k=2\n");
  write(ws, ".env.example", "API_KEY=\nNEW_KEY=\n");
  write(ws, "py/.env/lib/pkg.py", "changed venv file\n");
  write(ws, "a.txt", "after\n");
  const listed = ["a.txt", "py/.env/lib/pkg.py"];
  expect(await changedSince(ws, await snapshot(ws, deps), deps)).toEqual([]);
  expect(await changedSince(ws, commit, deps)).toEqual(listed);
  expect(await restore(ws, commit, deps)).toEqual(listed);
  expect(read(ws, ".env")).toBe("API_KEY=one\nNEW_KEY=two\n");
  expect(read(ws, "a.txt")).toBe("before\n");
});

// Rewinding to a checkpoint made before A1-11, when the .gitignore decided
// what was recorded, must not delete the ignored files that were there.
function madeTheOldWay(ws: string, commit: string): string {
  const git = ["--git-dir", shadowDir(ws, deps.storeRoot), "commit-tree", `${commit}^{tree}`, "-m", "checkpoint"];
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  return execFileSync("git", git, { encoding: "utf8", env }).trim();
}

test("a rewind to a checkpoint made the old way keeps the ignored files it never recorded", async () => {
  const ws = newWorkspace();
  write(ws, ".gitignore", "data/\n");
  write(ws, "src/main.rs", "v1\n");
  const old = madeTheOldWay(ws, await snapshot(ws, deps));

  write(ws, "data/app.sqlite", "the owner's database\n");
  write(ws, "src/main.rs", "v2\n");
  write(ws, "new.txt", "new\n");
  await snapshot(ws, deps);
  expect(await changedSince(ws, old, deps)).toEqual(["new.txt", "src/main.rs"]);
  expect(await restore(ws, old, deps)).toEqual(["new.txt", "src/main.rs"]);
  expect(read(ws, "data/app.sqlite")).toBe("the owner's database\n");
  expect(read(ws, "src/main.rs")).toBe("v1\n");
});

// A git-ignored build or cache folder is skipped by name: hashing a Rust
// target/ took 45 s the first time and stored 200 MB, again after each build.
test("rebuildable and cache folders are not recorded, rewound or listed", async () => {
  const ws = newWorkspace();
  write(ws, "src/main.rs", "v1\n");
  const commit = await snapshot(ws, deps);
  const folders = ["target", ".next", "__pycache__", "venv", "env", ".gradle", ".cache", "sub/.mypy_cache"];
  for (const folder of folders) write(ws, `${folder}/x`, "built\n");
  expect(await changedSince(ws, commit, deps)).toEqual([]);
  expect(await restore(ws, commit, deps)).toEqual([]);
  for (const folder of folders) expect(read(ws, `${folder}/x`)).toBe("built\n");
});
