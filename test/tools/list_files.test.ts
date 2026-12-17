import { afterAll, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, matchesGlob, relative } from "node:path";
import { listFilesTool, walkFiles } from "../../src/tools/list_files.ts";
import { runTool } from "../../src/tools/registry.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-list-")));
const ws = join(base, "ws");
const outside = join(base, "outside");
afterAll(() => rmSync(base, { recursive: true, force: true }));

function write(path: string, secondsAgo: number) {
  const full = join(ws, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, "x");
  const when = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(full, when, when);
}

write("old.ts", 300);
write("src/new.ts", 10);
write("src/mid.ts", 100);
write("src/readme.md", 5);
for (const skipped of [".git", "node_modules", "dist", "build", ".venv"]) write(`${skipped}/hidden.ts`, 1);
mkdirSync(outside);
writeFileSync(join(outside, "secret.ts"), "s");
symlinkSync(outside, join(ws, "link-out"));
symlinkSync(join(ws, "src"), join(ws, "link-in"));
symlinkSync(join(ws, "old.ts"), join(ws, "link-file.ts"));
execFileSync("mkfifo", [join(ws, "pipe.ts")]);

function list(input: unknown) {
  const ctx = { workspace: ws, thread: "t1", signal: new AbortController().signal, seen: new Map() };
  return runTool([listFilesTool], { name: "list_files", input }, ctx);
}

test("lists matching regular files, newest first", async () => {
  const result = await list({ pattern: "**/*.ts" });
  expect(result.status).toBe("completed");
  expect(result.output).toBe("src/new.ts\nsrc/mid.ts\nold.ts");
  expect(result.display).toEqual({ type: "files", paths: ["src/new.ts", "src/mid.ts", "old.ts"] });
});

test("the glob matches paths relative to the given folder", async () => {
  expect((await list({ pattern: "*.ts" })).output).toBe("old.ts");
  expect((await list({ pattern: "*.ts", path: "src" })).output).toBe("src/new.ts\nsrc/mid.ts");
  expect((await list({ pattern: "*.py" })).output).toBe("No files match *.py.");
});

test("a symlink to an outside folder is neither listed nor entered", async () => {
  const output = (await list({ pattern: "**" })).output;
  expect(output).not.toContain("secret");
  expect(output).not.toContain("link-");
  expect(output).not.toContain("pipe");
});

test("escapes are refused", async () => {
  for (const path of ["..", "../outside", outside, "link-out"]) {
    const result = await list({ pattern: "**", path });
    expect(result.status).toBe("error");
    expect(result.output).toContain("outside the workspace");
  }
});

test("a file or a missing folder as the path is an error", async () => {
  expect(await list({ pattern: "**", path: "old.ts" })).toEqual({ status: "error", output: "old.ts is not a folder." });
  expect((await list({ pattern: "**", path: "nope" })).status).toBe("error");
});

test("results stop at 500 with a note", async () => {
  for (let i = 0; i < 501; i++) write(`many/f${i}.txt`, 1000 + i);
  const result = await list({ pattern: "many/*.txt" });
  const lines = result.output.split("\n");
  expect(lines).toHaveLength(501);
  expect(lines[0]).toBe("many/f0.txt");
  expect(lines[499]).toBe("many/f499.txt");
  expect(lines[500]).toBe("(showing the newest 500 of 501 files; narrow the pattern or the path)");
});

// A command left running can swap the folder for a link once insideWorkspace
// has checked it. The swap here lands on the tool's next step, its statSync.
test("a folder swapped for a link after the check is refused, not listed", async () => {
  const workspace = join(base, "swap");
  const folder = join(workspace, "d");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "inside.ts"), "x");
  const stat = fs.statSync;
  const swapThenStat = (path: string) => {
    if (path === folder && !lstatSync(folder).isSymbolicLink()) {
      renameSync(folder, `${folder}-real`);
      symlinkSync(outside, folder);
    }
    return stat(path);
  };
  const stats = spyOn(fs, "statSync").mockImplementation(swapThenStat as typeof stat);
  try {
    const ctx = { workspace, thread: "t1", signal: new AbortController().signal, seen: new Map() };
    const result = await runTool([listFilesTool], { name: "list_files", input: { pattern: "**", path: "d" } }, ctx);
    expect(result.output).not.toContain("secret.ts");
    expect(result.status).toBe("error");
    expect(result.output).toContain("was swapped for a link during the listing");
  } finally {
    stats.mockRestore();
  }
});

// The walk awaits each readdir, so a Stop that arrives while it runs is seen.
test("the walk stops when the signal fires mid-walk", async () => {
  const stop = new AbortController();
  const ctx = { workspace: ws, thread: "t1", signal: stop.signal, seen: new Map() };
  const listing = runTool([listFilesTool], { name: "list_files", input: { pattern: "**" } }, ctx);
  stop.abort();
  expect((await listing).status).toBe("error");
});

// A realpath per walked file was most of the walk's time.
test("a listing realpaths as often for 501 files as for one", async () => {
  for (let i = 0; i < 501; i++) write(`wide/f${i}.txt`, 1);
  write("narrow/f.txt", 1);
  const savedHome = process.env.HOME;
  process.env.HOME = base;
  const realpaths = spyOn(fs, "realpathSync");
  try {
    const counts = [];
    for (const path of ["narrow", "wide"]) {
      realpaths.mockClear();
      expect((await list({ pattern: "*.txt", path })).status).toBe("completed");
      counts.push(realpaths.mock.calls.length);
    }
    expect(counts[1]).toBe(counts[0]!);
  } finally {
    realpaths.mockRestore();
    process.env.HOME = savedHome;
  }
});

// The listing as it was before it yielded: one synchronous glob, lstat and sort.
async function listedInOneTurn(pattern: string): Promise<string> {
  const files = await walkFiles(ws, new AbortController().signal);
  const matches = files.filter((file) => matchesGlob(relative(ws, file), pattern));
  const stamped = matches.map((file) => ({ file, mtime: lstatSync(file).mtimeMs }));
  const newest = stamped.sort((a, b) => b.mtime - a.mtime).slice(0, 500);
  const lines = newest.map(({ file }) => relative(ws, file));
  if (matches.length > 500) lines.push(`(showing the newest 500 of ${matches.length} files; narrow the pattern or the path)`);
  return lines.join("\n");
}

test("the output is the same as a listing in one turn", async () => {
  for (const pattern of ["**", "**/*.ts", "*.ts", "src/*", "many/*.txt"]) {
    expect((await list({ pattern })).output).toBe(await listedInOneTurn(pattern));
  }
});

test("a Stop between lstat batches ends the listing", async () => {
  for (let i = 0; i < 600; i++) write(`batches/f${i}.txt`, 1);
  const stop = new AbortController();
  const ctx = { workspace: ws, thread: "t1", signal: stop.signal, seen: new Map() };
  const lstat = fsPromises.lstat;
  const abortThenLstat = (path: string) => {
    stop.abort();
    return lstat(path);
  };
  const lstats = spyOn(fsPromises, "lstat").mockImplementation(abortThenLstat as typeof lstat);
  try {
    const result = await runTool([listFilesTool], { name: "list_files", input: { pattern: "batches/*" } }, ctx);
    expect(result.status).toBe("error");
    expect(lstats.mock.calls.length).toBe(256);
  } finally {
    lstats.mockRestore();
  }
});

test("a 20k-file listing never holds the event loop for 50 ms", async () => {
  const big = join(base, "big");
  for (let i = 0; i < 20_000; i++) {
    const folder = join(big, `pkg${i % 10}`, `mod${i % 100}`);
    if (i < 100) mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `f${i}.ts`), "x");
  }
  const savedHome = process.env.HOME;
  process.env.HOME = base;
  let longest = 0;
  let last = performance.now();
  const probe = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 2);
  try {
    const ctx = { workspace: big, thread: "t1", signal: new AbortController().signal, seen: new Map() };
    const result = await runTool([listFilesTool], { name: "list_files", input: { pattern: "**/*.ts" } }, ctx);
    expect(result.output).toEndWith("(showing the newest 500 of 20000 files; narrow the pattern or the path)");
    // The probe sees the last stretch after the listing only once it runs again.
    await new Promise((resume) => setTimeout(resume, 10));
    expect(longest).toBeLessThan(50);
  } finally {
    clearInterval(probe);
    process.env.HOME = savedHome;
  }
}, 30_000);
