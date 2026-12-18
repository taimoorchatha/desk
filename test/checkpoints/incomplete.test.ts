import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changedSince, IncompleteRewind, restore, snapshot, type SpawnFn } from "../../src/checkpoints/git.ts";
import { useFakeHome } from "./fixture.ts";

const { deps, newWorkspace, write, read } = useFakeHome();

// chmod can't stop root from writing.
const canHideFiles = process.getuid?.() !== 0;

async function failure(promise: Promise<unknown>): Promise<IncompleteRewind> {
  const err = await promise.then(() => undefined, (thrown) => thrown);
  expect(err).toBeInstanceOf(IncompleteRewind);
  return err as IncompleteRewind;
}

// A1-10: git stops at the first file it can't write, after others are done.
test.skipIf(!canHideFiles)("a rewind that fails part-way says which files it restored and which it left", async () => {
  const ws = newWorkspace();
  write(ws, "h.txt", "before\n");
  write(ws, "sub/f.txt", "before\n");
  const commit = await snapshot(ws, deps);
  write(ws, "h.txt", "after\n");
  write(ws, "sub/f.txt", "after\n");
  chmodSync(join(ws, "sub"), 0o555);
  try {
    const partial = await failure(restore(ws, commit, deps));
    expect([partial.restored, partial.leftInPlace]).toEqual([["h.txt"], ["sub/f.txt"]]);
    expect(read(ws, "h.txt")).toBe("before\n");
    expect(read(ws, "sub/f.txt")).toBe("after\n");
    expect(await changedSince(ws, commit, deps)).toEqual(["sub/f.txt"]);
  } finally {
    chmodSync(join(ws, "sub"), 0o755);
  }
});

// A1-9: a command the model left running writes a file again right after
// git did. git says it succeeded, but the file isn't the checkpoint's.
test("a file written again during the rewind is reported as left, not restored", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "before\n");
  write(ws, "b.txt", "before\n");
  const commit = await snapshot(ws, deps);
  write(ws, "a.txt", "after\n");
  write(ws, "b.txt", "after\n");

  const spawnAndMeddle: SpawnFn = (argv, policy, options) => {
    const child = deps.spawn(argv, policy, options);
    if (argv.includes("read-tree")) child.once("close", () => writeFileSync(join(ws, "b.txt"), "written again\n"));
    return child;
  };
  const partial = await failure(restore(ws, commit, { ...deps, spawn: spawnAndMeddle }));
  expect([partial.restored, partial.leftInPlace]).toEqual([["a.txt"], ["b.txt"]]);
  expect(partial.message).toContain("git left them as they were");
});

// A1-9: git add leaves a file it can't read with its old index entry, which
// after read-tree is the checkpoint's, so the file looked restored.
test.skipIf(!canHideFiles)("a file written again and made unreadable during the rewind is reported as left", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "before\n");
  write(ws, "b.txt", "before\n");
  const commit = await snapshot(ws, deps);
  write(ws, "a.txt", "after\n");
  write(ws, "b.txt", "after\n");

  const spawnAndLock: SpawnFn = (argv, policy, options) => {
    const child = deps.spawn(argv, policy, options);
    const lock = () => {
      writeFileSync(join(ws, "b.txt"), "the leftover process's content\n");
      chmodSync(join(ws, "b.txt"), 0o000);
    };
    if (argv.includes("read-tree")) child.once("close", lock);
    return child;
  };
  try {
    const partial = await failure(restore(ws, commit, { ...deps, spawn: spawnAndLock }));
    expect([partial.restored, partial.leftInPlace]).toEqual([["a.txt"], ["b.txt"]]);
  } finally {
    chmodSync(join(ws, "b.txt"), 0o644);
  }
});

// A1-10: when the check after read-tree can't run, files have still changed.
test("a rewind whose final check fails is still reported as one that may have changed files", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "before\n");
  const commit = await snapshot(ws, deps);
  write(ws, "a.txt", "after\n");
  write(ws, "new.txt", "new\n");

  let readTreeDone = false;
  const failAfterReadTree: SpawnFn = (argv, policy, options) => {
    if (readTreeDone) return deps.spawn(["/usr/bin/false"], policy, options);
    const child = deps.spawn(argv, policy, options);
    if (argv.includes("read-tree")) child.once("close", () => (readTreeDone = true));
    return child;
  };
  const partial = await failure(restore(ws, commit, { ...deps, spawn: failAfterReadTree }));
  expect([partial.restored, partial.leftInPlace, partial.mayHaveChanged]).toEqual([[], ["a.txt", "new.txt"], true]);
  expect(read(ws, "a.txt")).toBe("before\n");
});

test.skipIf(!canHideFiles)("a file that was already unreadable and untouched doesn't fail every rewind", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "before\n");
  write(ws, "locked.key", "secret\n");
  chmodSync(join(ws, "locked.key"), 0o000);
  const commit = await snapshot(ws, deps);
  write(ws, "a.txt", "after\n");
  expect(await restore(ws, commit, deps)).toEqual(["a.txt"]);
});
