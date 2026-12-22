import { afterAll, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { checkBwrapAtStart } from "../../src/sandbox/bwrap-version.ts";
import { insideWorkspace } from "../../src/tools/paths.ts";
import { runTool } from "../../src/tools/registry.ts";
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

function search(input: unknown, workspace = ws, stop = signal) {
  const ctx = { workspace, thread: "t1", signal: stop, seen: new Map() };
  return runTool([searchTool], { name: "search", input }, ctx);
}

// The same search through the plain scan, as if rg weren't installed.
async function searchWithoutRg(input: unknown, workspace = ws, stop = signal) {
  const which = spyOn(Bun, "which").mockReturnValue(null);
  try {
    return await search(input, workspace, stop);
  } finally {
    which.mockRestore();
  }
}

test("finds matching lines as path:line: text", async () => {
  const result = await search({ pattern: "needle" });
  expect(result.status).toBe("completed");
  expect(result.output).toBe("notes.md:1: a needle here\nsrc/a.ts:1: const needle = 1;");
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

test("an invalid regex is searched as plain text, saying so", async () => {
  writeFileSync(join(ws, "call.ts"), "foo(1);\nfoo\n");
  const expected = `"foo(" isn't valid regex, so it was searched as plain text.\ncall.ts:1: foo(1);`;
  expect(await search({ pattern: "foo(" })).toEqual({ status: "completed", output: expected });
  expect(await searchWithoutRg({ pattern: "foo(" })).toEqual({ status: "completed", output: expected });
  await expect(scanFiles({ pattern: "(" }, ws, signal)).rejects.toThrow();
  rmSync(join(ws, "call.ts"));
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

// The plain scan reads in desk's own process, where no sandbox stops a read.
// A command left running can swap a folder for a link at any moment, so each
// test makes the swap at one such moment and looks for outside's "needle".
function swapForLink(folder: string) {
  renameSync(folder, `${folder}-real`);
  symlinkSync(outside, folder);
}

function swapWorkspace(name: string): string {
  const workspace = join(base, name);
  mkdirSync(join(workspace, "d"), { recursive: true });
  writeFileSync(join(workspace, "d", "secret.ts"), "nothing here\n");
  return workspace;
}

// A signal whose nth check runs `act`. The walk checks once per folder (the
// workspace, then d), and the scan once before each file it opens.
function actAtCheck(nth: number, act: () => void): AbortSignal {
  const stop = new AbortController().signal;
  let checks = 0;
  stop.throwIfAborted = () => {
    checks++;
    if (checks === nth) act();
  };
  return stop;
}

test("the plain scan refuses a root whose folder became a link after the check", async () => {
  const workspace = swapWorkspace("swap-root");
  const file = insideWorkspace(workspace, "d/secret.ts");
  const folder = insideWorkspace(workspace, "d");
  swapForLink(join(workspace, "d"));
  await expect(scanFiles({ pattern: "needle" }, file, signal)).rejects.toThrow("changed while desk was opening it");
  await expect(scanFiles({ pattern: "needle" }, folder, signal)).rejects.toThrow("was swapped for a link during the listing");
});

test("search without rg refuses a folder swapped for a link between the walk and the read", async () => {
  const workspace = swapWorkspace("swap-walk");
  const stop = actAtCheck(3, () => swapForLink(join(workspace, "d")));
  const result = await searchWithoutRg({ pattern: "needle" }, workspace, stop);
  expect(result.status).toBe("error");
  expect(result.output).toContain("changed while desk was opening it");
  expect(result.output).not.toContain("needle outside");
});

// The walk said "a small file"; by the time it is opened that may be untrue.
test("the plain scan skips what the open file turns out to be: a FIFO, or over 2 MB", async () => {
  const workspace = swapWorkspace("swap-type");
  writeFileSync(join(workspace, "d", "secret.ts"), "needle\n");
  writeFileSync(join(workspace, "d", "grown.ts"), "needle\n");
  writeFileSync(join(workspace, "d", "small.ts"), "needle\n");
  const stop = actAtCheck(3, () => {
    rmSync(join(workspace, "d", "secret.ts"));
    execFileSync("mkfifo", [join(workspace, "d", "secret.ts")]);
    writeFileSync(join(workspace, "d", "grown.ts"), "needle\n" + "x".repeat(2 * 1024 * 1024));
  });
  const found = await scanFiles({ pattern: "needle" }, workspace, stop);
  expect(found.map((match) => basename(match.file))).toEqual(["small.ts"]);
});

test("output is sorted by path then line, grouped, the same on every run and without rg", async () => {
  const folder = join(ws, "order");
  for (const name of ["b", "a/z", "a/b", "c"]) {
    mkdirSync(join(folder, name, ".."), { recursive: true });
    writeFileSync(join(folder, name), "x\nspot 1\ny\nspot 2\n");
  }
  const expected = ["a/b", "a/z", "b", "c"].flatMap((name) => [`order/${name}:2: spot 1`, `order/${name}:4: spot 2`]).join("\n");
  for (let run = 0; run < 3; run++) expect((await search({ pattern: "spot", path: "order" })).output).toBe(expected);
  expect((await searchWithoutRg({ pattern: "spot", path: "order" })).output).toBe(expected);
});

test("each file shows 20 matches and says how many more it has", async () => {
  mkdirSync(join(ws, "busy"));
  writeFileSync(join(ws, "busy", "few"), "hit\n".repeat(25));
  writeFileSync(join(ws, "busy", "lots"), "hit\n".repeat(250));
  for (const run of [search, searchWithoutRg]) {
    const lines = (await run({ pattern: "hit", path: "busy" })).output.split("\n");
    expect(lines).toHaveLength(42);
    expect(lines[19]).toBe("busy/few:20: hit");
    expect(lines[20]).toBe("(+5 more in this file)");
    expect(lines[21]).toBe("busy/lots:1: hit");
    // rg counts 200 per file at most, so past that the count is a floor.
    expect(lines[41]).toBe("(+180 or more in this file)");
  }
});

test("a 5,000-match search stays under the budget, ending at a whole file", async () => {
  const folder = join(ws, "wide");
  mkdirSync(folder);
  const line = "hit " + "w".repeat(80) + "\n";
  for (let i = 0; i < 250; i++) writeFileSync(join(folder, `f${String(i).padStart(3, "0")}`), line.repeat(20));
  const output = (await search({ pattern: "hit", path: "wide" })).output;
  const lines = output.split("\n");
  const note = lines.pop()!;
  const shownFiles = lines.length / 20;
  expect(Number.isInteger(shownFiles)).toBe(true);
  expect(lines.join("\n").length).toBeLessThanOrEqual(20_000);
  expect(lines.every((shown, i) => shown === `wide/f${String(Math.floor(i / 20)).padStart(3, "0")}:${(i % 20) + 1}: ${line.trimEnd()}`)).toBe(true);
  expect(note).toBe(`(${(250 - shownFiles) * 20} more matches in ${250 - shownFiles} files; narrow the pattern, path or glob)`);
});

test("a first file bigger than the budget shows the lines that fit, never nothing", async () => {
  const folder = join(ws, "fat");
  mkdirSync(folder);
  const filler = "x".repeat(150);
  const block = [filler, filler, filler, "hit " + filler, filler, filler, filler, ""];
  writeFileSync(join(folder, "a"), Array.from({ length: 20 }, () => block.join("\n")).join("\n"));
  writeFileSync(join(folder, "b"), "hit small\n");
  for (const run of [search, searchWithoutRg]) {
    const lines = (await run({ pattern: "hit", path: "fat", context: 3 })).output.split("\n");
    expect(lines[3]).toBe(`fat/a:4: hit ${filler}`);
    const shownHits = lines.filter((line) => line.startsWith("fat/a:")).length;
    expect(shownHits).toBeGreaterThan(10);
    expect(lines.slice(0, -2).join("\n").length).toBeLessThanOrEqual(20_000);
    expect(lines.slice(-2)).toEqual([`(+${20 - shownHits} more in this file)`, "(1 more matches in 1 files; narrow the pattern, path or glob)"]);
  }
});

test("past 5,000 matches the search stops and says so", async () => {
  const folder = join(ws, "huge");
  mkdirSync(folder);
  for (let i = 0; i < 30; i++) writeFileSync(join(folder, `f${i}`), "hit\n".repeat(200));
  for (const run of [search, searchWithoutRg]) {
    const output = (await run({ pattern: "hit", path: "huge" })).output;
    expect(output).toEndWith("the search stopped after 5000 matches; narrow the pattern, path or glob)");
  }
});

test("a file cut off when the search stopped never shows its count as exact", async () => {
  const folder = join(ws, "stopped");
  mkdirSync(folder);
  for (let i = 0; i < 40; i++) writeFileSync(join(folder, `f${String(i).padStart(2, "0")}`), "hit\n".repeat(200));
  // Which file rg is printing when it is stopped changes from run to run.
  for (let run = 0; run < 3; run++) {
    const lines = (await search({ pattern: "hit", path: "stopped", files_only: true })).output.split("\n");
    expect(lines.pop()).toEndWith("the search stopped after 5000 matches; narrow the pattern, path or glob)");
    const exact = lines.filter((line) => !line.endsWith(" or more matches"));
    expect(exact).toEqual([]);
  }
});

test("long lines are clipped", async () => {
  writeFileSync(join(ws, "long.txt"), "long " + "y".repeat(2000));
  const clipped = (await search({ pattern: "long", path: "long.txt" })).output;
  expect(clipped).toBe(`long.txt:1: long ${"y".repeat(495)} ...`);
});

// Only rg reads a file this big: the plain scan, used when rg isn't installed
// (macOS and GitHub's runner image ship without it), skips any file over
// 2 MB, as its own test checks.
test.skipIf(Bun.which("rg") === null)("a line over 1 MB is left out quickly, and a match on one is counted", async () => {
  mkdirSync(join(ws, "huge-line"));
  writeFileSync(join(ws, "huge-line", "next"), "head\n" + "y".repeat(30_000_000) + "\nhit\n");
  const started = performance.now();
  expect((await search({ pattern: "hit", path: "huge-line", context: 1 })).output).toBe("huge-line/next:3: hit");
  // About 0.2 s; splitting all the buffered text again on every chunk took
  // up to 3 s here. The bound is loose because test machines run loaded.
  expect(performance.now() - started).toBeLessThan(2_000);
  writeFileSync(join(ws, "huge-line", "on"), "hit " + "y".repeat(2_000_000) + "\n");
  const output = (await search({ pattern: "hit", path: "huge-line/on" })).output;
  expect(output).toBe("(1 matching lines are over 1 MB, so they aren't shown)");
});

test("context shows lines around each match as path-line- text", async () => {
  mkdirSync(join(ws, "ctx"));
  writeFileSync(join(ws, "ctx", "f"), "a\nb\nhit\nc\nd\ne\nhit\nf\n");
  const expected = ["ctx/f-2- b", "ctx/f:3: hit", "ctx/f-4- c", "ctx/f-6- e", "ctx/f:7: hit", "ctx/f-8- f"].join("\n");
  for (const run of [search, searchWithoutRg]) {
    expect((await run({ pattern: "hit", path: "ctx", context: 1 })).output).toBe(expected);
    expect((await run({ pattern: "hit", path: "ctx", context: 3 })).output.split("\n")).toHaveLength(8);
  }
  for (const context of [4, -1, 1.5, "1"]) expect((await search({ pattern: "hit", context })).status).toBe("error");
});

test("files_only lists each file with its match count", async () => {
  mkdirSync(join(ws, "only"));
  writeFileSync(join(ws, "only", "a"), "hit\n");
  writeFileSync(join(ws, "only", "b"), "hit\n".repeat(3));
  writeFileSync(join(ws, "only", "c"), "hit\n".repeat(250));
  const expected = "only/a: 1 match\nonly/b: 3 matches\nonly/c: 200 or more matches";
  for (const run of [search, searchWithoutRg]) {
    expect((await run({ pattern: "hit", path: "only", files_only: true, context: 2 })).output).toBe(expected);
  }
});

test("ignore_case matches upper and lower case alike", async () => {
  mkdirSync(join(ws, "case"));
  writeFileSync(join(ws, "case", "f"), "Needle\n");
  for (const run of [search, searchWithoutRg]) {
    expect((await run({ pattern: "needle", path: "case" })).output).toBe("No matches for needle.");
    expect((await run({ pattern: "needle", path: "case", ignore_case: true })).output).toBe("case/f:1: Needle");
  }
});

test("with every option set, the pattern --files is still searched as text", async () => {
  mkdirSync(join(ws, "flags"));
  writeFileSync(join(ws, "flags", "f"), "before\nuse --FILES here\nafter\n");
  const output = (await search({ pattern: "--files", path: "flags", context: 1, ignore_case: true })).output;
  expect(output).toBe("flags/f-1- before\nflags/f:2: use --FILES here\nflags/f-3- after");
  const listed = await search({ pattern: "--files", path: "flags", files_only: true, ignore_case: true });
  expect(listed.output).toBe("flags/f: 1 match");
});

// bubblewrap 0.3.0 refuses desk's --ro-bind-try with exit 1, which rg means as
// "no matches", so the model was told the text isn't in the workspace (#99).
test("a search names the sandbox when the bubblewrap found at start is too old (#99)", async () => {
  const bin = mkdtempSync(join(tmpdir(), "desk-fake-bwrap-"));
  const fake = join(bin, "bwrap");
  writeFileSync(fake, '#!/bin/sh\necho "bubblewrap 0.3.0"\n');
  chmodSync(fake, 0o755);
  // As if rg were installed, so the search would go through the sandbox.
  const which = spyOn(Bun, "which").mockReturnValue("/usr/bin/rg");
  try {
    expect(checkBwrapAtStart(fake, true)?.detail).toContain("version 0.3.0");
    const result = await search({ pattern: "needle" });
    expect(result.status).toBe("error");
    expect(result.output).toContain(`The sandbox can't start, so the search didn't run: the bubblewrap at ${fake} is version 0.3.0`);
    expect(result.output).toContain("The owner can fix it: install bubblewrap 0.3.1 or newer");
  } finally {
    which.mockRestore();
    checkBwrapAtStart(fake, false);
    rmSync(bin, { recursive: true, force: true });
  }
});
