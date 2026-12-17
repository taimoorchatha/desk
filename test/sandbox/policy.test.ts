import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "../../src/config.ts";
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
  const guarded = ["src/sandbox/index.ts", "src/permissions/x.ts", "src/http/guard.ts", "src/http/link.ts", "src/dev.ts", "src/main.ts", "src/serve.ts", "src/config.ts", "node_modules/zod/index.js", ".git/config", "package.json", "bun.lock", ".githooks/pre-commit", "src/service/index.ts", "src/machines/ssh.ts", "src/machines/known-hosts.ts", "src/cli/open.ts", "src/http/setup.ts", "src/http/sessions.ts", "src/http/signin.ts", "src/http/signin-dialog.ts", "src/http/client-process.ts"];
  for (const path of guarded) expect(isProtected(join(checkout, path))).toBe(true);
  const editable = ["src/tools/search.ts", "src/new-file.ts", "src/web/app.tsx", "test/x.test.ts", "docs/x.md"];
  for (const path of editable) expect(isProtected(join(checkout, path))).toBe(false);
  expect(isProtected(join(ws, ".env.local"))).toBe(true);
  expect(isProtected(join(ws, "deep", ".env"))).toBe(true);
  expect(isProtected(join(ws, "src", "tools", "search.ts"))).toBe(false);
  expect(isProtected(join(ws, "env.md"))).toBe(false);
});

test("a submodule's and a linked worktree's git control files are protected", () => {
  const control = [".git/modules/libs/sub/config", ".git/modules/s/hooks/post-checkout", ".git/worktrees/w/commondir", ".git/worktrees/w/config.worktree"];
  for (const path of control) expect(isProtected(join(ws, "repo", path))).toBe(true);
  expect(isProtected(join(ws, "repo", ".git/modules/s/index"))).toBe(false);
});

test("a HEAD can be written only where git keeps one", () => {
  const gitHeads = [".git/HEAD", ".git/logs/HEAD", ".git/worktrees/w/HEAD", ".git/modules/libs/s/HEAD", ".git/refs/remotes/origin/HEAD"];
  for (const path of gitHeads) expect(isProtected(join(ws, "repo", path))).toBe(false);
  const stray = ["HEAD", "pkg/head", ".git/refs/heads/x/HEAD", "sub/.GIT"];
  for (const path of stray) expect(isProtected(join(ws, "repo", path))).toBe(true);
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
    expect(sandboxStatus()).toEqual({ unsandboxed: true });
  } finally {
    config.unsandboxed = saved;
  }
});
