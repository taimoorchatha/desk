import { expect, test } from "bun:test";
import { chmodSync, symlinkSync } from "node:fs";
import { changedSince, restore, snapshot } from "../../src/checkpoints/git.ts";
import { useFakeHome } from "./fixture.ts";

const { deps, newWorkspace, write, read } = useFakeHome();

// chmod can't stop root from reading a file.
const canHideFiles = process.getuid?.() !== 0;

// A1-12: one file desk can't read used to make every snapshot of the folder fail.
test.skipIf(!canHideFiles)("an unreadable file is skipped and named; the rest is still checkpointed and rewound", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  write(ws, "locked.key", "secret\n");
  chmodSync(`${ws}/locked.key`, 0o000);

  const skipped: string[][] = [];
  const commit = await snapshot(ws, { ...deps, skipped: (paths) => skipped.push(paths) });
  expect(skipped).toEqual([["locked.key"]]);

  write(ws, "a.txt", "two\n");
  expect(await restore(ws, commit, deps)).toEqual(["a.txt"]);
  expect(read(ws, "a.txt")).toBe("one\n");
});

test.skipIf(!canHideFiles)("a file that becomes unreadable keeps its last checkpointed content, and nothing fails", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  write(ws, "b.txt", "keep\n");
  const first = await snapshot(ws, deps);
  write(ws, "b.txt", "changed\n");
  chmodSync(`${ws}/b.txt`, 0o000);
  write(ws, "a.txt", "two\n");

  const second = await snapshot(ws, deps);
  expect(second).not.toBe(first);
  expect(await changedSince(ws, second, deps)).toEqual([]);
});

test("a snapshot with nothing unreadable doesn't call skipped", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  let called = false;
  await snapshot(ws, { ...deps, skipped: () => (called = true) });
  expect(called).toBe(false);
});

// A1-12: git's words about a bad file can't be trusted to name it, so the
// files left out are listed from the index. Each of these made every later
// snapshot of the folder throw while they were read from stderr.
async function skippedBySnapshot(ws: string): Promise<string[]> {
  const skipped: string[] = [];
  await snapshot(ws, { ...deps, skipped: (paths) => skipped.push(...paths) });
  return skipped;
}

test("a symlink named .gitmodules, which git refuses as an invalid path, is skipped and named", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  symlinkSync("a.txt", `${ws}/.gitmodules`);
  expect(await skippedBySnapshot(ws)).toEqual([".gitmodules"]);
  write(ws, "a.txt", "two\n");
  expect(await changedSince(ws, await snapshot(ws, deps), deps)).toEqual([]);
});

// git refuses the name only on macOS, where HFS+ ignores the character
// (core.protectHFS is on by default only there). On Linux it is an ordinary
// file, and is checkpointed like one.
test("a name git reads as .git with an invisible character is skipped, not fatal", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  write(ws, ".g\u200cit", "x\n");
  const readAsGit = process.platform === "darwin";
  expect(await skippedBySnapshot(ws)).toEqual(readAsGit ? [".g\u200cit"] : []);
});

test.skipIf(!canHideFiles)("an unreadable file whose name has a line break is named whole", async () => {
  const ws = newWorkspace();
  write(ws, "a.txt", "one\n");
  write(ws, "notes\nkey", "x\n");
  chmodSync(`${ws}/notes\nkey`, 0o000);
  expect(await skippedBySnapshot(ws)).toEqual(["notes\nkey"]);
});

test.skipIf(!canHideFiles)("a name that imitates git's error text can't blame a recorded file", async () => {
  const ws = newWorkspace();
  write(ws, "innocent.txt", "fine\n");
  const decoy = "x'\nerror: unable to index file 'innocent.txt";
  write(ws, decoy, "x\n");
  chmodSync(`${ws}/${decoy}`, 0o000);
  expect(await skippedBySnapshot(ws)).toEqual([decoy]);
});
