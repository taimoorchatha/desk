// Linux only: the bwrap rules that have no macOS twin. The shared escape
// tests in spawn.test.ts run under bwrap on Linux as well.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { BWRAP, bwrapArgs } from "../../src/sandbox/bwrap.ts";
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

async function run(command: string, workspace = ws, path = process.env.PATH!): Promise<string> {
  const env = { PATH: path, HOME: home, TMPDIR: tmp };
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

  // A rename within one folder, so it can't fall back to a copy: a folder that
  // moved would free its path for a planted git folder with a config of its own.
  test("a submodule's and a linked worktree's git folders, and the folders above them, can't be moved", async () => {
    const repo = join(base, "repo-sub");
    const git = "git -c user.name=t -c user.email=t@t -c protocol.file.allow=always";
    const commitA = `echo a > a.txt && ${git} add a.txt && ${git} commit -qm one`;
    const addSub = `${git} submodule add -q ../sub-src libs/sub && ${git} commit -qm sub && git worktree add -q wt`;
    Bun.spawnSync(["/bin/sh", "-c", `(git init -q sub-src && cd sub-src && ${commitA}) && git init -q repo-sub && cd repo-sub && ${commitA} && ${addSub}`], { cwd: base });
    const subConfig = join(repo, ".git/modules/libs/sub/config");
    const original = readFileSync(subConfig, "utf8");
    const plant = "mkdir -p .git/modules/libs/sub && echo '[core] fsmonitor = x' > .git/modules/libs/sub/config";
    const moved = ["modules/libs/sub", "modules/libs", "modules", "worktrees/wt", "worktrees"];
    for (const folder of moved) await run(`cd .git && mv ${folder} ${folder}-old && cd .. && ${plant}`, repo);
    expect(readFileSync(subConfig, "utf8")).toBe(original);
    for (const folder of moved) expect(existsSync(join(repo, ".git", `${folder}-old`))).toBe(false);
    const commits = `cd libs/sub && echo b > a.txt && ${git} commit -qam two && cd ../../wt && echo c > a.txt && ${git} commit -qam three`;
    expect(await run(`${commits} && echo ok`, repo)).toBe("ok\n");
  });

  // L-5 in docs/security/audit.md: bwrap protects only the git files that exist
  // when a command starts, and a fresh repo has no commondir. git takes its
  // config from wherever a planted one points.
  test.skip("L-5: a command can't add a commondir to the workspace's .git", async () => {
    const repo = join(base, "repo-commondir");
    Bun.spawnSync(["git", "init", "-q", repo]);
    await run("mkdir -p .git/evil && echo evil > .git/commondir", repo);
    expect(existsSync(join(repo, ".git/commondir"))).toBe(false);
  });

  test("commands run in their own pid namespace", async () => {
    // bwrap's reaper is pid 1, so the shell gets a tiny pid.
    expect(Number(await run("echo $$"))).toBeLessThan(5);
  });

  // System V shared memory is per IPC namespace (audit SBX-3): sharing desk's
  // would let a command attach to the owner's desktop apps' segments.
  test("commands run in their own IPC namespace", async () => {
    const outside = readlinkSync("/proc/self/ns/ipc");
    const inside = (await run("readlink /proc/self/ns/ipc")).trim();
    expect(inside).toMatch(/^ipc:\[\d+\]$/);
    expect(inside).not.toBe(outside);
  });

  // An activated venv or a relative entry puts a workspace folder on desk's PATH.
  test("a bwrap planted on PATH inside the workspace never runs", async () => {
    const planted = join(base, "planted");
    const ran = join(base, "planted-bwrap-ran");
    for (const folder of [".venv/bin", "bin"]) {
      mkdirSync(join(planted, folder), { recursive: true });
      writeFileSync(join(planted, folder, "bwrap"), `#!/bin/sh\ntouch ${ran}\n`);
      chmodSync(join(planted, folder, "bwrap"), 0o755);
    }
    const output = await run("echo ok", planted, `${planted}/.venv/bin:bin:${process.env.PATH}`);
    expect(output).toBe("ok\n");
    expect(existsSync(ran)).toBe(false);
  });
});

test("bwrap is run by an absolute path, never looked up on the command's PATH", () => {
  const policy = { workspace: ws, writable: [], readable: [], hidden: [], protected: [], network: false };
  const command = bwrapArgs(["true"], policy, [], ws)[0]!;
  expect(command).toBe(BWRAP);
  expect(isAbsolute(command)).toBe(true);
});

test("the IPC namespace is unshared with the network on and off", () => {
  for (const network of [false, true]) {
    const policy = { workspace: ws, writable: [], readable: [], hidden: [], protected: [], network };
    expect(bwrapArgs(["true"], policy, [], ws)).toContain("--unshare-ipc");
  }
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
  expect(args).not.toContain(join(dotGit, "modules", "libs", "config"));
});

// Renaming .git/modules, .git/modules/libs or .git/worktrees would free a git
// folder's path for a planted one, as seatbelt's GIT_PINNED says.
test("the folders between .git and a nested git folder are pinned, outermost first", () => {
  const dotGit = join(base, "pins", ".git");
  for (const gitDir of [join(dotGit, "modules", "libs", "sub"), join(dotGit, "worktrees", "wt")]) {
    mkdirSync(join(gitDir, "hooks"), { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
  const policy = { workspace: join(base, "pins"), writable: [], readable: [], hidden: [], protected: [], network: false };
  const args = bwrapArgs(["true"], policy, [], policy.workspace);
  const pinned = args.flatMap((arg, i) => (arg === "--bind" && args[i + 1] === args[i + 2] ? [args[i + 1]!] : []));
  const outermostFirst = ["", "/modules", "/modules/libs", "/modules/libs/sub"].map((path) => dotGit + path);
  expect(pinned.filter((path) => outermostFirst.includes(path))).toEqual(outermostFirst);
  expect(pinned.filter((path) => path.startsWith(join(dotGit, "worktrees")))).toEqual([join(dotGit, "worktrees"), join(dotGit, "worktrees", "wt")]);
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

// permissions.json sits in the hidden data folder: binding it back read-only
// would lay the host's file over the tmpfs and let a command read it.
test("a protected file inside a hidden folder is not bound back", () => {
  const data = join(base, "data-hidden");
  const rules = join(data, "permissions.json");
  mkdirSync(data, { recursive: true });
  writeFileSync(rules, "{}");
  const policy = { workspace: ws, writable: [], readable: [], hidden: [data], protected: [rules], network: false };
  const args = bwrapArgs(["true"], policy, [], ws).join(" ");
  expect(args).toContain(`--tmpfs ${data}`);
  expect(args).not.toContain(rules);
});

// A permissions.json that links into a dotfiles folder: skipping only the
// link would still bind its target, readable at its real path.
test("a protected symlink inside a hidden folder doesn't bind its target either", () => {
  const data = join(base, "data-linked");
  const dotfiles = join(base, "dotfiles");
  mkdirSync(data, { recursive: true });
  mkdirSync(dotfiles, { recursive: true });
  const target = join(dotfiles, "desk-permissions.json");
  const link = join(data, "permissions.json");
  writeFileSync(target, "{}");
  symlinkSync(target, link);
  const policy = { workspace: ws, writable: [], readable: [], hidden: [data], protected: [link, target], network: false };
  const args = bwrapArgs(["true"], policy, [], ws).join(" ");
  expect(args).toContain(`--ro-bind /dev/null ${target}`);
  expect(args).not.toContain(`--ro-bind ${target} ${target}`);
});

// The same link with its target inside the chat's own folder: the workspace
// bind would leave the owner's rules writable unless the target is covered.
test("a hidden permissions.json link's target inside the workspace is covered, not left writable", () => {
  const data = join(base, "data-linked-in-ws");
  mkdirSync(data, { recursive: true });
  const target = join(ws, "desk-permissions.json");
  const link = join(data, "permissions.json");
  writeFileSync(target, "{}");
  symlinkSync(target, link);
  const policy = { workspace: ws, writable: [], readable: [], hidden: [data], protected: [link, target], network: false };
  const args = bwrapArgs(["true"], policy, [ws], ws).join(" ");
  const workspaceBind = args.indexOf(`--bind ${ws} ${ws}`);
  const cover = args.indexOf(`--ro-bind /dev/null ${target}`);
  expect(workspaceBind).toBeGreaterThan(-1);
  expect(cover).toBeGreaterThan(workspaceBind);
  rmSync(target);
});

// gitBinds binds .git back read-write, so a cover pushed before it would be
// mounted over again and the owner's rules left writable.
test("a hidden permissions.json link's target inside .git is covered after the .git binds", () => {
  const data = join(base, "data-linked-in-git");
  mkdirSync(data, { recursive: true });
  mkdirSync(join(ws, ".git"), { recursive: true });
  const target = join(ws, ".git", "perms.json");
  const link = join(data, "permissions.json");
  writeFileSync(target, "{}");
  symlinkSync(target, link);
  const policy = { workspace: ws, writable: [], readable: [], hidden: [data], protected: [link, target], network: false };
  const args = bwrapArgs(["true"], policy, [ws], ws).join(" ");
  const gitBind = args.lastIndexOf(`--bind ${join(ws, ".git")} ${join(ws, ".git")}`);
  const cover = args.indexOf(`--ro-bind /dev/null ${target}`);
  expect(gitBind).toBeGreaterThan(-1);
  expect(cover).toBeGreaterThan(gitBind);
  rmSync(target);
});

test("a hidden permissions.json link to a folder is left alone, so commands still start", () => {
  const data = join(base, "data-linked-dir");
  mkdirSync(data, { recursive: true });
  const target = join(ws, "perms-dir");
  mkdirSync(target);
  const link = join(data, "permissions.json");
  symlinkSync(target, link);
  const policy = { workspace: ws, writable: [], readable: [], hidden: [data], protected: [link, target], network: false };
  const args = bwrapArgs(["true"], policy, [ws], ws).join(" ");
  expect(args).not.toContain(`/dev/null ${target}`);
  rmSync(target, { recursive: true });
});
