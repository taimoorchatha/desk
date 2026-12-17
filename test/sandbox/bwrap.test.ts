// Linux only: the bwrap rules that have no macOS twin. The shared escape
// tests in spawn.test.ts run under bwrap on Linux as well.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bwrapArgs } from "../../src/sandbox/bwrap.ts";
import { defaultPolicy, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "./required.ts";

// bwrap is Linux-only, so elsewhere the file skips even when a sandbox is required.
const onLinux = process.platform === "linux";
const noBwrap = !onLinux || skipWithoutSandbox(Bun.which("bwrap") !== null);
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-bwrap-")));
const home = join(base, "home");
const ws = join(home, "ws");
const savedHome = process.env.HOME;
let tmp = "";

beforeAll(() => {
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, ".env"), "KEY=original");
  process.env.HOME = home;
  tmp = threadTempDir(`t-bwrap-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

async function run(command: string, workspace = ws): Promise<string> {
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], defaultPolicy(workspace, tmp, false), { cwd: workspace, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  await new Promise((resolve) => child.once("close", resolve));
  return output;
}

describe.skipIf(noBwrap)("bwrap", () => {
  test("agent and docker sockets are out of reach", async () => {
    const uid = process.getuid!();
    const output = await run(`ls -A /run/user/${uid} /tmp | grep -v desk-; test -S /var/run/docker.sock && echo DOCKER`);
    expect(output).not.toContain("ssh-");
    expect(output).not.toContain("gnupg");
    expect(output).not.toContain("DOCKER");
  });

  test("an existing .env file in the workspace can't be written", async () => {
    await run("echo KEY=changed > .env");
    expect(readFileSync(join(ws, ".env"), "utf8")).toBe("KEY=original");
  });

  // spawn.test.ts's repos sit inside the workspace, which only seatbelt covers
  // (SECURITY.md), so bwrap's cover of the workspace's own .git is tested here.
  test("the workspace's own .git config and hooks can't be changed, nor the folders moved", async () => {
    const repo = join(base, "repo-ws");
    Bun.spawnSync(["git", "init", "-q", repo]);
    const config = readFileSync(join(repo, ".git/config"), "utf8");
    const attacks = ["git config core.hooksPath x", "echo 'exit 0' > .git/hooks/pre-commit", "mv .git moved", "mv .git/hooks .git/old-hooks"];
    for (const attack of attacks) await run(attack, repo);
    expect(readFileSync(join(repo, ".git/config"), "utf8")).toBe(config);
    for (const path of [".git/hooks/pre-commit", "moved", ".git/old-hooks"]) expect(existsSync(join(repo, path))).toBe(false);
  });

  test("commands run in their own pid namespace", async () => {
    // bwrap's reaper is pid 1, so the shell gets a tiny pid.
    expect(Number(await run("echo $$"))).toBeLessThan(5);
  });
});

// The command line is built the same way on any platform, so this runs everywhere.
test("a workspace repo's .git is pinned in place and its config and hooks are read-only", () => {
  const repo = join(base, "repo");
  const linked = join(base, "linked");
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  writeFileSync(join(repo, ".git", "config"), "[core]\n");
  mkdirSync(linked);
  writeFileSync(join(linked, ".git"), "gitdir: elsewhere\n");
  const policy = (workspace: string) => ({ workspace, writable: [], readable: [], hidden: [], protected: [], network: false });

  const args = bwrapArgs(["true"], policy(repo), [], repo).join(" ");
  const dotGit = join(repo, ".git");
  const expected = `--bind ${dotGit} ${dotGit} --ro-bind ${dotGit}/config ${dotGit}/config --ro-bind ${dotGit}/hooks ${dotGit}/hooks`;
  expect(args).toContain(expected);
  expect(args).not.toContain("commondir");

  const linkedGit = join(linked, ".git");
  expect(bwrapArgs(["true"], policy(linked), [], linked).join(" ")).toContain(`--ro-bind ${linkedGit} ${linkedGit}`);
});

test("a tmpfs covers /var/tmp and $TMPDIR, and the thread's own temp folder is bound back after it", () => {
  const policy = { workspace: ws, writable: [tmp], readable: [], hidden: [], protected: [], network: false };
  const args = bwrapArgs(["true"], policy, [], ws).join(" ");
  const covered = args.indexOf(`--tmpfs ${realpathSync(tmpdir())} `);
  expect(covered).toBeGreaterThan(-1);
  expect(args).toContain("--tmpfs /var/tmp ");
  expect(args.indexOf(`--bind ${tmp} ${tmp}`)).toBeGreaterThan(covered);
});

test("every submodule's and linked worktree's git folder is pinned, with its control files read-only", () => {
  const dotGit = join(base, "super", ".git");
  const submodule = join(dotGit, "modules", "libs", "sub");
  const worktree = join(dotGit, "worktrees", "wt");
  for (const gitDir of [submodule, worktree]) mkdirSync(join(gitDir, "hooks"), { recursive: true });
  writeFileSync(join(submodule, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(submodule, "config"), "[core]\n");
  writeFileSync(join(worktree, "HEAD"), "ref: refs/heads/wt\n");
  writeFileSync(join(worktree, "commondir"), "../..\n");
  const policy = { workspace: join(base, "super"), writable: [], readable: [], hidden: [], protected: [], network: false };

  const args = bwrapArgs(["true"], policy, [], policy.workspace).join(" ");
  expect(args).toContain(`--bind ${submodule} ${submodule} --ro-bind ${submodule}/config ${submodule}/config --ro-bind ${submodule}/hooks ${submodule}/hooks`);
  expect(args).toContain(`--bind ${worktree} ${worktree} --ro-bind ${worktree}/commondir ${worktree}/commondir --ro-bind ${worktree}/hooks ${worktree}/hooks`);
  expect(args).not.toContain(join(dotGit, "modules", "libs") + " ");
});

// A write outside the workspace must fail, as on macOS, not land in a tmpfs
// that is thrown away. home is inside $TMPDIR here, so its cover would be no
// mount point once $TMPDIR's tmpfs is over it.
test("the covers are read-only once everything under them is bound back, and a nested one is left out", () => {
  const policy = { workspace: ws, writable: [tmp], readable: [], hidden: [], protected: [], network: false };
  const args = bwrapArgs(["true"], policy, [home], ws);
  const targets = (flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
  expect(targets("--tmpfs")).toContain(realpathSync(tmpdir()));
  expect(targets("--tmpfs")).not.toContain(home);
  expect(targets("--remount-ro")).toEqual(targets("--tmpfs"));
  expect(args.indexOf("--remount-ro")).toBeGreaterThan(args.lastIndexOf("--bind"));
});

// Renaming guarded/ would carry rules.json away, and a new guarded/ could hold anything.
test("each folder between the workspace and a protected path is pinned before the path is bound", () => {
  const rules = join(ws, "guarded", "deeper", "rules.json");
  mkdirSync(join(ws, "guarded", "deeper"), { recursive: true });
  writeFileSync(rules, "{}");
  const policy = { workspace: ws, writable: [], readable: [], hidden: [], protected: [rules], network: false };
  const args = bwrapArgs(["true"], policy, [], ws).join(" ");
  const guarded = join(ws, "guarded");
  const pins = `--bind ${guarded} ${guarded} --bind ${guarded}/deeper ${guarded}/deeper --ro-bind ${rules} ${rules}`;
  expect(args).toContain(pins);
  expect(args).not.toContain(`--bind ${ws} ${ws} --bind ${ws} `);
});

// Remounting /tmp read-only would make a workspace at /tmp read-only too.
// Here the cover is a home outside $TMPDIR, so nothing else leaves it out.
test("a cover a workspace holds is left out, so the workspace stays writable", () => {
  const folder = realpathSync(mkdtempSync("/var/tmp/desk-bwrap-"));
  try {
    const policy = { workspace: folder, writable: [], readable: [], hidden: [], protected: [], network: false };
    const args = bwrapArgs(["true"], policy, [folder], folder).join(" ");
    expect(args).not.toContain(`--tmpfs ${folder} `);
    expect(args).not.toContain(`--remount-ro ${folder} `);
    expect(args).toContain(`--bind ${folder} ${folder}`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
