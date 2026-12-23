import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "../../src/config.ts";
import { NICE } from "../../src/sandbox/nice.ts";
import { defaultPolicy, hiddenPaths, isHidden, isProtected, sandboxStatus, threadTempDir, workspaceProblem } from "../../src/sandbox/index.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-policy-")));
const home = join(base, "home");
const ws = join(home, "ws");
const outsideHidden = join(base, "hidden-outside");
const savedHome = process.env.HOME;
const savedHide = config.hide;
const checkout = resolve(import.meta.dir, "../..");

beforeAll(() => {
  mkdirSync(join(home, ".desk-checkpoints"), { recursive: true });
  mkdirSync(join(home, ".desk-old"));
  mkdirSync(join(home, "dotfiles", "secrets"), { recursive: true });
  mkdirSync(ws);
  mkdirSync(outsideHidden);
  writeFileSync(join(home, ".desk-old", "x"), "x");
  symlinkSync(join(home, "dotfiles", "secrets"), join(home, ".secrets"));
  symlinkSync(join(home, ".desk-old"), join(ws, "link-to-hidden"));
  symlinkSync(home, join(base, "home-link"));
  process.env.HOME = home;
  config.hide = [outsideHidden, join(home, ".secrets")];
});

afterAll(() => {
  process.env.HOME = savedHome;
  config.hide = savedHide;
  rmSync(base, { recursive: true, force: true });
});

test("~/.desk*, DESK_HIDE and a symlink to them are hidden", () => {
  expect(isHidden(join(home, ".desk-old", "x"))).toBe(true);
  expect(isHidden(join(home, ".desk", "desk.db"))).toBe(true);
  expect(isHidden(join(home, ".desk-checkpoints"))).toBe(true);
  expect(isHidden(join(outsideHidden, "a"))).toBe(true);
  expect(isHidden(join(ws, "link-to-hidden", "x"))).toBe(true);
  expect(isHidden(join(ws, "notes.md"))).toBe(false);
});

test("a hidden symlink is hidden at both ends", () => {
  const hidden = hiddenPaths();
  expect(hidden).toContain(join(home, ".secrets"));
  expect(hidden).toContain(join(home, "dotfiles", "secrets"));
  expect(isHidden(join(home, "dotfiles", "secrets", "key"))).toBe(true);
});

test("desk's guard rails, node_modules and .env files are protected; its other source is not", () => {
  const guarded = ["src/sandbox/index.ts", "src/permissions/x.ts", "src/http/guard.ts", "src/http/link.ts", "src/dev.ts", "src/main.ts", "src/serve.ts", "src/config.ts", "node_modules/zod/index.js", ".git/config", "package.json", "bun.lock", "bunfig.toml", "tsconfig.json", ".githooks/pre-commit", "src/service/index.ts", "src/machines/ssh.ts", "src/machines/known-hosts.ts", "src/cli/open.ts", "src/http/setup.ts", "src/http/sessions.ts", "src/http/signin.ts", "src/http/signin-dialog.ts", "src/http/client-process.ts", "src/terminal/pty.ts", "src/terminal/env.ts", "src/http/terminals.ts"];
  for (const path of guarded) expect(isProtected(join(checkout, path))).toBe(true);
  const editable = ["src/tools/search.ts", "src/new-file.ts", "src/web/app.tsx", "test/x.test.ts", "docs/x.md"];
  for (const path of editable) expect(isProtected(join(checkout, path))).toBe(false);
  expect(isProtected(join(ws, ".env.local"))).toBe(true);
  expect(isProtected(join(ws, "deep", ".env"))).toBe(true);
  expect(isProtected(join(ws, "src", "tools", "search.ts"))).toBe(false);
  expect(isProtected(join(ws, "env.md"))).toBe(false);
});

test("release files, and files that spawn or decide sandbox paths, are protected, built or not (B-10, A1-18)", () => {
  const guarded = ["src/pool/procs.ts", "src/pool/watch.ts", "src/pool/probe/macos.ts", "src/pool/probe/new.ts", "src/checkpoints/git.ts", "src/cli/remote.ts", "src/cli/doctor.ts", "src/tools/paths.ts", "src/trust/file.ts", "test/sandbox/audit.test.ts", ".github/workflows/ci.yml", "scripts/build.ts", "install.sh", ".npmrc", ".gitattributes", ".gitignore", "dist/desk", "dist/SHASUMS256.txt"];
  for (const path of guarded) expect(isProtected(join(checkout, path))).toBe(true);
  expect(isProtected(join(checkout, "test/tools/paths.test.ts"))).toBe(false);
});

// Bun reads the nearest tsconfig.json or jsconfig.json, the nearest
// package.json and every node_modules above an importing file, so one in
// src/ could swap what src/permissions imports (audit 2, SBX-2).
test("tsconfig.json, jsconfig.json, package.json and node_modules are protected at any depth in the checkout, and only there", () => {
  const nested = ["src/tsconfig.json", "src/jsconfig.json", "src/package.json", "src/node_modules/zod/index.js", "src/http/tsconfig.json", "src/memory/package.json", "jsconfig.json", "test/node_modules"];
  for (const path of nested) expect(isProtected(join(checkout, path))).toBe(true);
  expect(isProtected(join(checkout, "src/tsconfig.ts"))).toBe(false);
  expect(isProtected(join(checkout, "src/web/my-package.json"))).toBe(false);
  for (const path of ["tsconfig.json", "package.json", "node_modules/zod/index.js", "src/tsconfig.json"]) expect(isProtected(join(ws, path))).toBe(false);
});

test.skipIf(process.platform !== "darwin")("nested import configs are protected under APFS's case folding", () => {
  for (const path of ["SRC/TSCONFIG.JSON", "src/tscon\uFB01g.json", "src/Node_Modules/zod/index.js"]) expect(isProtected(join(checkout, path))).toBe(true);
});

// The spawn audit (audit.test.ts) lets these files start processes outside the
// sandbox, so desk's own edits must never reach any file that has such a call.
test("every source file that spawns a process is protected", () => {
  const spawns = [/\bspawn\(/, /Bun\.spawn/, /Bun\.\$/, /child_process/, /\bexecSync?\(/, /\bexecFile\(/];
  const files = readdirSync(join(checkout, "src"), { recursive: true, encoding: "utf8" }).filter((name) => /\.tsx?$/.test(name));
  const spawners = files.filter((name) => spawns.some((pattern) => pattern.test(readFileSync(join(checkout, "src", name), "utf8"))));
  expect(spawners.length).toBeGreaterThan(5);
  const unprotected = spawners.filter((name) => !isProtected(join(checkout, "src", name)));
  expect(unprotected).toEqual([]);
});

// Native code runs in desk's own process, outside every sandbox, so desk
// must not be able to edit a file that calls it (GR-B9, SECFIN-3).
test("every source file that calls native code through bun:ffi is protected", () => {
  const files = readdirSync(join(checkout, "src"), { recursive: true, encoding: "utf8" }).filter((name) => /\.tsx?$/.test(name));
  const native = files.filter((name) => /from "bun:ffi"/.test(readFileSync(join(checkout, "src", name), "utf8")));
  expect(native.length).toBeGreaterThan(2);
  expect(native.filter((name) => !isProtected(join(checkout, "src", name)))).toEqual([]);
});

// macOS volumes ignore letter case, so the file tools must too (B-8).
test.skipIf(process.platform !== "darwin")("a guard-rail path that doesn't exist yet is protected in any letter case", () => {
  expect(isProtected(join(checkout, "DIST/new.js"))).toBe(true);
  expect(isProtected(join(checkout, "Scripts/new.ts"))).toBe(true);
  expect(isProtected(join(checkout, "SRC/Sandbox/new.ts"))).toBe(true);
  expect(isProtected(join(checkout, "SRC/Tools/Search.ts"))).toBe(false);
});

// APFS folds case the way Unicode does, so a ligature or long s is a letter too.
test.skipIf(process.platform !== "darwin")("a guard-rail path is protected under APFS's Unicode case folding", () => {
  for (const name of ["BUNFIG.TOML", "bun\uFB01g.toml", "di\u017Ft/x", "di\uFB06/x", ".gitattribute\u017F"]) {
    expect(isProtected(join(checkout, name))).toBe(true);
  }
  expect(isProtected(join(checkout, "docs/x.md"))).toBe(false);
});

test("a submodule's and a linked worktree's git control files are protected", () => {
  const control = [".git/modules/libs/sub/config", ".git/modules/s/hooks/post-checkout", ".git/worktrees/w/commondir", ".git/worktrees/w/config.worktree"];
  for (const path of control) expect(isProtected(join(ws, "repo", path))).toBe(true);
  expect(isProtected(join(ws, "repo", ".git/modules/s/index"))).toBe(false);
});

// nice runs outside the sandbox, so it must come from the OS's own folders.
test("nice is found in /usr/bin or /bin, never /usr/local", () => {
  expect(["/usr/bin/nice", "/bin/nice"]).toContain(NICE);
});

// APFS folds .git's children like any other name, so the git control rules must too.
test.skipIf(process.platform !== "darwin")("git control files are protected under APFS's Unicode case folding", () => {
  for (const path of [".git/hoo\u212As/x", ".git/hook\u017F/x", ".g\u0131t/config", ".git/con\uFB01g"]) {
    expect(isProtected(join(ws, "repo", path))).toBe(true);
  }
});

test("a HEAD can be written only where git keeps one", () => {
  const gitHeads = [".git/HEAD", ".git/logs/HEAD", ".git/worktrees/w/HEAD", ".git/modules/libs/s/HEAD", ".git/refs/remotes/origin/HEAD"];
  for (const path of gitHeads) expect(isProtected(join(ws, "repo", path))).toBe(false);
  const stray = ["HEAD", "pkg/head", ".git/refs/heads/x/HEAD", "sub/.GIT"];
  for (const path of stray) expect(isProtected(join(ws, "repo", path))).toBe(true);
});

test("a stray HEAD is protected on Linux too, where foldCase does nothing", () => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  try {
    for (const path of ["HEAD", "evil/HEAD", ".git/refs/heads/x/HEAD"]) expect(isProtected(join(ws, "repo", path))).toBe(true);
  } finally {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
  }
});

test("/, home and folders overlapping a hidden path can't be workspaces", () => {
  expect(workspaceProblem("/")).toContain("is / or your home folder");
  expect(workspaceProblem(home)).toContain("is / or your home folder");
  expect(workspaceProblem(join(base, "home-link"))).toContain("is / or your home folder");
  expect(workspaceProblem(base)).toContain("which desk keeps hidden");
  expect(workspaceProblem(join(home, ".desk-old"))).toContain("which desk keeps hidden");
  expect(workspaceProblem(join(home, "dotfiles"))).toContain("which desk keeps hidden");
  expect(workspaceProblem(ws)).toBeUndefined();
});

test("defaultPolicy uses real paths and refuses a bad workspace", () => {
  const tmp = threadTempDir(`t-policy-${process.pid}`);
  expect(tmp).toBe(realpathSync(join(tmpdir(), `desk-t-policy-${process.pid}`)));
  const policy = defaultPolicy(ws, tmp, false);
  expect(policy.workspace).toBe(ws);
  expect(policy.writable).toEqual([tmp]);
  expect(policy.readable).toContain(join(home, ".cargo"));
  expect(policy.network).toBe(false);
  expect(() => defaultPolicy(home, tmp, false)).toThrow("is / or your home folder");
  expect(() => defaultPolicy(ws, join(home, ".desk-old"), false)).toThrow("which desk keeps hidden");
  rmSync(tmp, { recursive: true });
});

test("the status names the sandbox, or says commands run unsandboxed", () => {
  const expected = process.platform === "darwin" ? "seatbelt" : process.platform === "linux" && Bun.which("bwrap") ? "bwrap" : null;
  if (!config.unsandboxed) expect(sandboxStatus()).toEqual({ kind: expected });
  const saved = config.unsandboxed;
  config.unsandboxed = true;
  try {
    expect(sandboxStatus()).toEqual({ unsandboxed: true, by: "shell" });
  } finally {
    config.unsandboxed = saved;
  }
});
