import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideWorkspaceError, expandHome, insideWorkspace, shown } from "../../src/tools/paths.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-paths-")));
const ws = join(base, "ws");
const outside = join(base, "outside");
mkdirSync(join(ws, "src"), { recursive: true });
mkdirSync(outside);
writeFileSync(join(ws, "src", "a.ts"), "a");
writeFileSync(join(outside, "secret"), "s");
symlinkSync(outside, join(ws, "link-out"));
symlinkSync(join(ws, "src"), join(ws, "link-in"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("relative and absolute paths inside are allowed", () => {
  expect(insideWorkspace(ws, "src/a.ts")).toBe(join(ws, "src", "a.ts"));
  expect(insideWorkspace(ws, join(ws, "src", "a.ts"))).toBe(join(ws, "src", "a.ts"));
  expect(insideWorkspace(ws, ".")).toBe(ws);
});

test("new files inside are allowed", () => {
  expect(insideWorkspace(ws, "src/new/deep.ts")).toBe(join(ws, "src", "new", "deep.ts"));
});

test("escapes with .. or absolute paths are refused", () => {
  expect(() => insideWorkspace(ws, "../outside/secret")).toThrow(OutsideWorkspaceError);
  expect(() => insideWorkspace(ws, "/etc/hosts")).toThrow(OutsideWorkspaceError);
  expect(() => insideWorkspace(ws, "src/../../outside")).toThrow(OutsideWorkspaceError);
});

test("symlinks are followed before the check", () => {
  expect(() => insideWorkspace(ws, "link-out/secret")).toThrow(OutsideWorkspaceError);
  expect(() => insideWorkspace(ws, "link-out/new-file")).toThrow(OutsideWorkspaceError);
  expect(insideWorkspace(ws, "link-in/a.ts")).toBe(join(ws, "src", "a.ts"));
});

test("a dangling symlink is checked by where it points", () => {
  symlinkSync(join(outside, "not-yet"), join(ws, "dangling-out"));
  symlinkSync(join(ws, "src", "later.ts"), join(ws, "dangling-in"));
  expect(() => insideWorkspace(ws, "dangling-out")).toThrow(OutsideWorkspaceError);
  expect(insideWorkspace(ws, "dangling-in")).toBe(join(ws, "src", "later.ts"));
});

test("a symlink loop is refused, not followed forever", () => {
  symlinkSync(join(ws, "loop-b"), join(ws, "loop-a"));
  symlinkSync(join(ws, "loop-a"), join(ws, "loop-b"));
  expect(() => insideWorkspace(ws, "loop-a")).toThrow(OutsideWorkspaceError);
});

test("a look-alike sibling folder is not inside", () => {
  mkdirSync(`${ws}-other`, { recursive: true });
  expect(() => insideWorkspace(ws, `${ws}-other/x`)).toThrow(OutsideWorkspaceError);
});

test("shown paths are relative to the workspace", () => {
  expect(shown(ws, join(ws, "src", "a.ts"))).toBe(join("src", "a.ts"));
  expect(shown(ws, ws)).toBe(".");
});

test("expandHome expands only a leading ~ or ~/", () => {
  expect(expandHome("~")).toBe(homedir());
  expect(expandHome("~/projects")).toBe(join(homedir(), "projects"));
  expect(expandHome("~other/x")).toBe("~other/x");
  expect(expandHome("/srv/~/x")).toBe("/srv/~/x");
});

test("DESK_WORKSPACE may start with ~", () => {
  const script = 'const { config } = await import("./src/config.ts"); console.log(config.defaults.workspace);';
  const env = { ...process.env, DESK_WORKSPACE: "~/projects" };
  const run = Bun.spawnSync(["bun", "-e", script], { env, cwd: join(import.meta.dir, "../..") });
  expect(run.stdout.toString().trim()).toBe(join(homedir(), "projects"));
});
