import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFilesTool } from "../../src/tools/list_files.ts";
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

// The walk awaits each readdir, so a Stop that arrives while it runs is seen.
test("the walk stops when the signal fires mid-walk", async () => {
  const stop = new AbortController();
  const ctx = { workspace: ws, thread: "t1", signal: stop.signal, seen: new Map() };
  const listing = runTool([listFilesTool], { name: "list_files", input: { pattern: "**" } }, ctx);
  stop.abort();
  expect((await listing).status).toBe("error");
});
