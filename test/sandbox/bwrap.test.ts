// Linux only: the bwrap rules that have no macOS twin. The shared escape
// tests in spawn.test.ts run under bwrap on Linux as well.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

async function run(command: string, network = false): Promise<string> {
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], defaultPolicy(ws, tmp, network), { cwd: ws, env });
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
