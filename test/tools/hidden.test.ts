import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "../../src/config.ts";
import { editFileTool } from "../../src/tools/edit-file.ts";
import { listFilesTool, walkFiles } from "../../src/tools/list_files.ts";
import { readFileTool } from "../../src/tools/read_file.ts";
import { runTool } from "../../src/tools/registry.ts";
import { scanFiles, searchTool } from "../../src/tools/search.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";
import type { Seen, ToolCtx, ToolDef } from "../../src/types.ts";

const ws = realpathSync(mkdtempSync(join(tmpdir(), "desk-hidden-")));
const vault = join(ws, "vault");
const savedHide = config.hide;
const signal = new AbortController().signal;

beforeAll(() => {
  mkdirSync(vault);
  writeFileSync(join(vault, "key.txt"), "needle SECRET\n");
  writeFileSync(join(ws, "notes.md"), "needle here\n");
  writeFileSync(join(ws, ".env"), "KEY=original\n");
  symlinkSync(join(vault, "key.txt"), join(ws, "innocent.txt"));
  // Hidden after the workspace was chosen, as a later DESK_HIDE would be.
  config.hide = [vault];
});

afterAll(() => {
  config.hide = savedHide;
  rmSync(ws, { recursive: true, force: true });
});

function call(def: ToolDef, input: unknown, seen = new Map<string, Seen>()) {
  const ctx: ToolCtx = { workspace: ws, thread: "t-hidden", signal, seen };
  return runTool([def], { name: def.name, input }, ctx);
}

test("read_file refuses a hidden path, directly or through a symlink", async () => {
  for (const path of ["vault/key.txt", "innocent.txt"]) {
    const result = await call(readFileTool, { path });
    expect(result).toEqual({ status: "error", output: `${path} is hidden from desk's tools` });
  }
});

test("write_file and edit_file refuse a protected file", async () => {
  const seen = new Map<string, Seen>();
  // Read with the owner's switch on, so only the protection stands in the way.
  const ownerCtx: ToolCtx = { workspace: ws, thread: "t-hidden", signal, seen, readEnvFiles: true };
  expect((await runTool([readFileTool], { name: "read_file", input: { path: ".env" } }, ownerCtx)).status).toBe("completed");
  const write = await call(writeFileTool, { path: ".env", content: "KEY=changed\n" }, seen);
  expect(write.status).toBe("error");
  expect(write.output).toContain(".env is protected");
  const edit = await call(editFileTool, { path: ".env", old_text: "original", new_text: "changed" }, seen);
  expect(edit.output).toContain(".env is protected");
  const create = await call(writeFileTool, { path: "app/.env.local", content: "DESK_UNSANDBOXED=1\n" });
  expect(create.output).toContain("app/.env.local is protected");
  expect(readFileSync(join(ws, ".env"), "utf8")).toBe("KEY=original\n");
  expect(existsSync(join(ws, "app", ".env.local"))).toBe(false);
});

// macOS file systems ignore case, so `.ENV.local` is the file a loader opens as `.env.local`.
test("write_file refuses a .env file in any letter case", async () => {
  for (const path of [".ENV.local", "cased/.Env"]) {
    const result = await call(writeFileTool, { path, content: "DESK_UNSANDBOXED=1\n" });
    expect(result.output).toContain(`${path} is protected`);
    expect(existsSync(join(ws, path))).toBe(false);
  }
});

test("with desk's checkout as the workspace, write_file refuses its guard rails but not its other files", async () => {
  const checkout = resolve(import.meta.dir, "../..");
  const ctx: ToolCtx = { workspace: checkout, thread: "t-hidden", signal, seen: new Map() };
  const guarded = ["src/sandbox/desk-probe.ts", "src/dev.ts", "package.json", "node_modules/desk-probe.js"];
  // docs/ isn't watched by dev mode, so this probe never restarts a running desk.
  const writable = "docs/desk-probe.md";
  try {
    for (const path of guarded) {
      const result = await runTool([writeFileTool], { name: "write_file", input: { path, content: "x" } }, ctx);
      expect(result.output).toContain(`${path} is protected`);
    }
    expect(existsSync(join(checkout, "src/sandbox/desk-probe.ts"))).toBe(false);
    const result = await runTool([writeFileTool], { name: "write_file", input: { path: writable, content: "x" } }, ctx);
    expect(result.status).toBe("completed");
  } finally {
    for (const path of ["src/sandbox/desk-probe.ts", "node_modules/desk-probe.js", writable]) rmSync(join(checkout, path), { force: true });
  }
});

test("write_file and edit_file refuse a repo's git config, hooks, commondir and .git file", async () => {
  mkdirSync(join(ws, "repo", ".git", "hooks"), { recursive: true });
  writeFileSync(join(ws, "repo", ".git", "config"), "[core]\n");
  const seen = new Map<string, Seen>();
  expect((await call(readFileTool, { path: "repo/.git/config" }, seen)).status).toBe("completed");
  const edit = await call(editFileTool, { path: "repo/.git/config", old_text: "[core]", new_text: "[core] hooksPath = x" }, seen);
  expect(edit.output).toContain("is protected");
  const paths = ["repo/.git/config", "repo/.GIT/Config", "repo/.git/hooks/pre-commit", "repo/.git/commondir", "sub/.git"];
  for (const path of paths) {
    expect((await call(writeFileTool, { path, content: "x" })).output).toContain(`${path} is protected`);
  }
  expect(readFileSync(join(ws, "repo", ".git", "config"), "utf8")).toBe("[core]\n");
  expect(existsSync(join(ws, "repo", ".git", "hooks", "pre-commit"))).toBe(false);
  for (const path of ["repo/.git/info/exclude", ".gitignore", ".github/ci.yml"]) {
    expect((await call(writeFileTool, { path, content: "x" })).status).toBe("completed");
  }
});

test("list_files leaves hidden folders out", async () => {
  const result = await call(listFilesTool, { pattern: "**/*.txt" });
  expect(result.output).toBe("No files match **/*.txt.");
});

// The walk matches hidden paths by prefix, which is only right from the real
// path, so it takes no root that is a link. insideWorkspace's answer never is.
test("a symlinked root is refused, so no hidden folder is reached through it", async () => {
  const link = join(tmpdir(), `desk-hidden-link-${process.pid}`);
  symlinkSync(ws, link);
  try {
    await expect(walkFiles(link, signal)).rejects.toThrow("was swapped for a link");
    await expect(scanFiles({ pattern: "needle" }, link, signal)).rejects.toThrow("was swapped for a link");
    expect((await walkFiles(ws, signal)).filter((file) => file.includes("vault"))).toEqual([]);
  } finally {
    rmSync(link);
  }
});

test("search leaves hidden folders out, with or without rg", async () => {
  const found = await scanFiles({ pattern: "needle" }, ws, signal);
  expect(found.map((match) => match.file)).toEqual([join(ws, "notes.md")]);
  // rg runs in the sandbox, which refuses a workspace that holds a hidden path.
  const result = await call(searchTool, { pattern: "needle" });
  expect(result.output).not.toContain("SECRET");
});
