import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCtx } from "../../src/types.ts";
import { fileHash } from "../../src/tools/paths.ts";
import { readFileTool } from "../../src/tools/read_file.ts";
import { acceptShownChanges, writeFileTool } from "../../src/tools/write-file.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-write-")));
const ws = join(base, "ws");
const outside = join(base, "outside");
mkdirSync(ws);
mkdirSync(outside);
symlinkSync(outside, join(ws, "link-out"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

function ctx(): ToolCtx {
  return { workspace: ws, thread: "t", signal: new AbortController().signal, seen: new Map() };
}

function write(c: ToolCtx, path: string, content: string) {
  return writeFileTool.run(writeFileTool.parse({ path, content }), c);
}

test("creates a new file and its parent folders, and records it as seen", async () => {
  const c = ctx();
  const result = await write(c, "a/b/new.txt", "one\ntwo\n");
  const abs = join(ws, "a", "b", "new.txt");
  expect(result.isError).toBeUndefined();
  expect(result.output).toBe("Created a/b/new.txt (2 lines)");
  expect(readFileSync(abs, "utf8")).toBe("one\ntwo\n");
  expect(c.seen.get(abs)?.hash).toBe(fileHash("one\ntwo\n"));
  expect(result.display).toEqual({ type: "diff", path: "a/b/new.txt", before: "", after: "one\ntwo\n", line: 1 });
});

test("refuses to overwrite a file the model has not seen", async () => {
  writeFileSync(join(ws, "unseen.txt"), "theirs");
  const result = await write(ctx(), "unseen.txt", "mine");
  expect(result.isError).toBe(true);
  expect(result.output).toContain("read it first, it changed since you saw it");
  expect(readFileSync(join(ws, "unseen.txt"), "utf8")).toBe("theirs");
});

test("refuses a file that changed since it was seen", async () => {
  const c = ctx();
  const abs = join(ws, "changed.txt");
  writeFileSync(abs, "v1");
  c.seen.set(abs, { hash: fileHash("v1") });
  writeFileSync(abs, "v2 from someone else");
  const result = await write(c, "changed.txt", "mine");
  expect(result.isError).toBe(true);
  expect(readFileSync(abs, "utf8")).toBe("v2 from someone else");
});

test("overwrites a seen file with a diff, and can write it again", async () => {
  const c = ctx();
  const abs = join(ws, "seen.txt");
  writeFileSync(abs, "old");
  c.seen.set(abs, { hash: fileHash("old") });
  const first = await write(c, "seen.txt", "new");
  expect(first.output).toBe("Wrote seen.txt (1 lines)");
  expect(first.display).toEqual({ type: "diff", path: "seen.txt", before: "old", after: "new", line: 1 });
  const second = await write(c, "seen.txt", "newer");
  expect(second.isError).toBeUndefined();
  expect(readFileSync(abs, "utf8")).toBe("newer");
});

test("escapes are refused without throwing", async () => {
  for (const path of ["../outside/x.txt", join(outside, "y.txt"), "link-out/z.txt"]) {
    const result = await write(ctx(), path, "x");
    expect(result.isError).toBe(true);
    expect(result.output).toContain("outside the workspace");
  }
  expect(existsSync(join(outside, "x.txt"))).toBe(false);
  expect(existsSync(join(outside, "z.txt"))).toBe(false);
});

test("refuses a folder", async () => {
  mkdirSync(join(ws, "folder"));
  const result = await write(ctx(), "folder", "x");
  expect(result).toEqual({ output: "folder is not a regular file", isError: true });
});

test("parse rejects bad input with a readable error", () => {
  expect(() => writeFileTool.parse({ path: "a.txt" })).toThrow(/content/);
  expect(() => writeFileTool.parse({ path: "", content: "x" })).toThrow();
});

test("a large rewrite skips the diff display", async () => {
  const big = "x".repeat(250 * 1024);
  const result = await write(ctx(), "big.txt", big);
  expect(result.display).toBeUndefined();
});

// Only the change and 3 lines each side are stored, so the diff stays small
// and still says where in the file it is.
test("a change in the middle of a 100 KB file stores under 2 KB, at the right line", async () => {
  const c = ctx();
  const abs = join(ws, "large.txt");
  const lines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1} ${"x".repeat(40)}`);
  const before = lines.join("\n");
  writeFileSync(abs, before);
  c.seen.set(abs, { hash: fileHash(before) });
  lines[999] = "changed";
  const result = await write(c, "large.txt", lines.join("\n"));
  if (result.display?.type !== "diff") throw new Error("expected a diff display");
  expect(Buffer.byteLength(JSON.stringify(result.display))).toBeLessThan(2048);
  expect(result.display.line).toBe(997);
  expect(result.display.before.split("\n")).toEqual(before.split("\n").slice(996, 1003));
  expect(result.display.after.split("\n")[3]).toBe("changed");
});

test("a stale write shows lines that are gone, and the next turn's write needs no read", async () => {
  const c = ctx();
  const abs = join(ws, "shrink.txt");
  writeFileSync(abs, "a\nb\nc\n");
  await readFileTool.run({ path: "shrink.txt" }, c);
  writeFileSync(abs, "a\nc\n");
  const refused = await write(c, "shrink.txt", "mine\n");
  expect(refused.output).toBe("shrink.txt changed since you read it, so this change was not made. Lines 2-2 as you saw them are gone; the rest is as you saw it.");
  expect(readFileSync(abs, "utf8")).toBe("a\nc\n");
  expect((await write(c, "shrink.txt", "mine\n")).isError).toBe(true);
  acceptShownChanges(c.seen);
  expect((await write(c, "shrink.txt", "mine\n")).isError).toBeUndefined();
});

test("refuses to create a .git folder, in any letter case, but writes inside one that exists", async () => {
  for (const path of [".git/HEAD", "sub/.git/refs/x", ".GIT/description", "a/.Git/x"]) {
    const result = await write(ctx(), path, "x");
    expect(result.isError).toBe(true);
    expect(result.output).toContain("would create a .git folder");
  }
  expect(existsSync(join(ws, ".git"))).toBe(false);
  expect(existsSync(join(ws, "sub"))).toBe(false);

  mkdirSync(join(ws, "repo/.git"), { recursive: true });
  const inside = await write(ctx(), "repo/.git/description", "mine");
  expect(inside.isError).toBeUndefined();
  const config = await write(ctx(), "repo/.git/config", "x");
  expect(config.output).toContain("is protected");
});
