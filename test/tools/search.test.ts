import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinTools, runTool, toApiTools } from "../../src/tools/registry.ts";
import { scanFiles, searchTool } from "../../src/tools/search.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-search-")));
const ws = join(base, "ws");
const outside = join(base, "outside");
const marker = join(base, "pre-ran");
mkdirSync(join(ws, "src"), { recursive: true });
mkdirSync(outside);
writeFileSync(join(ws, "src", "a.ts"), "const needle = 1;\nother\n");
writeFileSync(join(ws, "notes.md"), "a needle here\n");
writeFileSync(join(outside, "secret.ts"), "needle outside\n");
// If --pre=sh were taken as a flag, rg would run each file through sh.
writeFileSync(join(ws, "evil.txt"), `touch ${marker}\nuse --pre=sh to preprocess\n`);
symlinkSync(outside, join(ws, "link-out"));
symlinkSync(join(outside, "secret.ts"), join(ws, "link-file.ts"));
execFileSync("mkfifo", [join(ws, "pipe.ts")]);
afterAll(() => rmSync(base, { recursive: true, force: true }));

const signal = new AbortController().signal;

function search(input: unknown) {
  const ctx = { workspace: ws, thread: "t1", signal, seen: new Map() };
  return runTool([searchTool], { name: "search", input }, ctx);
}

function sortedLines(output: string): string[] {
  return output.split("\n").sort();
}

test("finds matching lines as path:line: text", async () => {
  const result = await search({ pattern: "needle" });
  expect(result.status).toBe("completed");
  expect(sortedLines(result.output)).toEqual(["notes.md:1: a needle here", "src/a.ts:1: const needle = 1;"]);
  expect((await search({ pattern: "needle", glob: "*.ts" })).output).toBe("src/a.ts:1: const needle = 1;");
  expect((await search({ pattern: "needle", path: "src" })).output).toBe("src/a.ts:1: const needle = 1;");
  expect((await search({ pattern: "nothing-like-this" })).output).toBe("No matches for nothing-like-this.");
});

test("the pattern --pre=sh is searched as text and runs nothing", async () => {
  const result = await search({ pattern: "--pre=sh" });
  expect(result.output).toBe("evil.txt:2: use --pre=sh to preprocess");
  expect(existsSync(marker)).toBe(false);
});

test("escapes are refused", async () => {
  for (const path of ["..", "../outside", outside, "link-out", "link-file.ts"]) {
    const result = await search({ pattern: "needle", path });
    expect(result.status).toBe("error");
    expect(result.output).toContain("outside the workspace");
  }
});

// The message differs (rg's parse error or JavaScript's), so only the status
// is checked: the suite must pass with or without rg installed.
test("a bad regular expression is an error", async () => {
  expect((await search({ pattern: "(" })).status).toBe("error");
  await expect(scanFiles({ pattern: "(" }, ws, signal)).rejects.toThrow();
});

test("a FIFO as the path is refused instead of hanging", async () => {
  const result = await search({ pattern: "x", path: "pipe.ts" });
  expect(result).toEqual({ status: "error", output: "pipe.ts is not a file or folder, so it can't be searched." });
});

test("the fallback scan finds the same lines and skips symlinks and FIFOs", async () => {
  const input = { pattern: "needle" };
  const found = (await scanFiles(input, ws, signal)).map((match) => `${match.file}:${match.line}`);
  expect(found.sort()).toEqual([join(ws, "notes.md:1"), join(ws, "src", "a.ts:1")]);
  const pre = await scanFiles({ pattern: "--pre=sh" }, ws, signal);
  expect(pre.map((match) => match.line)).toEqual([2]);
  expect(await scanFiles({ pattern: "needle", glob: "*.ts" }, ws, signal)).toHaveLength(1);
});

test("the fallback scan stops when the signal fires mid-walk", async () => {
  const stop = new AbortController();
  const scan = scanFiles({ pattern: "needle" }, ws, stop.signal);
  stop.abort();
  await expect(scan).rejects.toThrow("aborted");
});

test("matches stop at 500 with a note, and long lines are clipped", async () => {
  mkdirSync(join(ws, "many"));
  for (const name of ["a", "b", "c"]) writeFileSync(join(ws, "many", name), "hit\n".repeat(250));
  const lines = (await search({ pattern: "hit", path: "many" })).output.split("\n");
  expect(lines).toHaveLength(501);
  expect(lines[500]).toBe("(stopped at 500 matches; narrow the pattern, path or glob)");
  expect(await scanFiles({ pattern: "hit" }, join(ws, "many"), signal)).toHaveLength(501);

  writeFileSync(join(ws, "long.txt"), "long " + "y".repeat(2000));
  const clipped = (await search({ pattern: "long", path: "long.txt" })).output;
  expect(clipped).toBe(`long.txt:1: long ${"y".repeat(495)} ...`);
});

test("the builtin tools are the three read-only tools, sorted", () => {
  expect(toApiTools(builtinTools).map((tool) => tool.name)).toEqual(["list_files", "read_file", "search"]);
  for (const def of builtinTools) expect(def.parallel).toBe(true);
});
