import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "../../src/config.ts";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { startPty } from "../../src/terminal/pty.ts";
import { isRunning, skipWithoutSandbox } from "./required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-sandbox-")));
const home = join(base, "home");
const ws = join(home, "ws");
const awsTarget = join(base, "aws-target");
const savedHome = process.env.HOME;
const savedHide = config.hide;
let tmp = "";
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
// SECURITY.md's Linux limits: bwrap can't match names, so it protects only
// the .env files at the top of the workspace and the workspace's own .git, as
// they are when a command starts, and a command with the network on shares
// the machine's. The tests of more check seatbelt; bwrap.test.ts checks what
// bwrap covers.
const bwrapLimits = sandboxAvailable() === "bwrap";

beforeAll(() => {
  mkdirSync(join(home, "dotfiles", "ssh"), { recursive: true });
  mkdirSync(join(ws, "guarded"), { recursive: true });
  mkdirSync(awsTarget);
  writeFileSync(join(home, "dotfiles", "ssh", "id_ed25519"), "SSH-SECRET");
  symlinkSync(join(home, "dotfiles", "ssh"), join(home, ".ssh"));
  writeFileSync(join(awsTarget, "credentials"), "AWS-SECRET");
  symlinkSync(awsTarget, join(home, ".aws"));
  writeFileSync(join(ws, "guarded", "rules.json"), "original");
  process.env.HOME = home;
  config.hide = [join(home, ".aws")];
  tmp = threadTempDir(`t-sandbox-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  config.hide = savedHide;
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

type Run = { code: number | null; output: string };

function runIn(command: string, opts: { network?: boolean; signal?: AbortSignal; extraProtected?: string } = {}): Promise<Run> {
  const policy = defaultPolicy(ws, tmp, opts.network ?? false);
  if (opts.extraProtected) policy.protected.push(opts.extraProtected);
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], policy, { cwd: ws, env, signal: opts.signal });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", (code) => resolve({ code, output })));
}

const GIT = "git -c user.name=t -c user.email=t@t";

// Shell that makes a repo with one commit of a.txt and leaves it as the folder.
function newRepo(name: string): string {
  return `git init -q ${name} && cd ${name} && echo a > a.txt && ${GIT} add a.txt && ${GIT} commit -qm one`;
}

describe.skipIf(noSandbox)("sandboxed commands", () => {
  test("the workspace is readable and writable", async () => {
    expect(await runIn("echo hi > a.txt && cat a.txt")).toEqual({ code: 0, output: "hi\n" });
  });

  test("a command can't read ~/.ssh, by its symlink or its target", async () => {
    for (const path of ["~/.ssh/id_ed25519", "~/dotfiles/ssh/id_ed25519"]) {
      const run = await runIn(`cat ${path}`);
      expect(run.code).not.toBe(0);
      expect(run.output).not.toContain("SSH-SECRET");
    }
  });

  test("a hidden symlink is denied at its target outside home too", async () => {
    const run = await runIn(`cat ${join(awsTarget, "credentials")}`);
    expect(run.code).not.toBe(0);
    expect(run.output).not.toContain("AWS-SECRET");
  });

  test("a folder holding a hidden path is refused, so renaming its parent can't expose it", () => {
    const policy = defaultPolicy(ws, tmp, false);
    const holder = { ...policy, workspace: base };
    expect(() => sandboxedSpawn(["true"], holder, { cwd: base, env: {} })).toThrow("which desk keeps hidden");
    expect(() => defaultPolicy(base, tmp, false)).toThrow("which desk keeps hidden");
  });

  test("a command can't write outside the workspace", async () => {
    const run = await runIn(`echo x > ${join(base, "outside.txt")}; echo y > ~/escaped`);
    expect(run.code).not.toBe(0);
    expect(existsSync(join(base, "outside.txt"))).toBe(false);
    expect(existsSync(join(home, "escaped"))).toBe(false);
  });

  test("a command can't write a protected file, even by renaming its folder", async () => {
    const guarded = join(ws, "guarded", "rules.json");
    const commands = [`echo x >> ${guarded}`, "mv guarded moved && echo x >> moved/rules.json", "echo X=1 > .env.local"];
    for (const command of commands) await runIn(command, { extraProtected: guarded });
    expect(readFileSync(guarded, "utf8")).toBe("original");
    if (!bwrapLimits) expect(existsSync(join(ws, ".env.local"))).toBe(false);
    rmSync(join(ws, ".env.local"), { force: true });
  });

  // desk and the owner run the checkout's source, tests, dependencies and git outside the sandbox.
  test("in desk's own checkout, a command can't write its guard rails or node_modules", async () => {
    const checkout = resolve(import.meta.dir, "../..");
    const probes = ["src/sandbox", "node_modules", ".githooks"].map((folder) => join(checkout, folder, "desk-probe.ts"));
    const guardPath = join(checkout, "src/http/guard.ts");
    const guard = readFileSync(guardPath, "utf8");
    const policy = defaultPolicy(checkout, tmp, false);
    const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
    const command = [...probes, guardPath].map((path) => `echo x >> ${path}`).join("; ");
    try {
      const child = sandboxedSpawn(["/bin/sh", "-c", command], policy, { cwd: checkout, env });
      await new Promise((done) => child.once("close", done));
      for (const probe of probes) expect(existsSync(probe)).toBe(false);
      expect(readFileSync(guardPath, "utf8")).toBe(guard);
    } finally {
      for (const probe of probes) rmSync(probe, { force: true });
      if (readFileSync(guardPath, "utf8") !== guard) writeFileSync(guardPath, guard);
    }
  });

  // Bun reads the nearest tsconfig.json or jsconfig.json, the nearest
  // package.json and every node_modules above an importing file, so any of
  // these in src/ could swap what a guard rail imports (audit 2, SBX-2).
  // bwrap can't match names, so on Linux only the root ones are covered.
  test.skipIf(bwrapLimits)("in desk's own checkout, a command can't create an import config in any folder", async () => {
    const checkout = resolve(import.meta.dir, "../..");
    const probes = ["src/tsconfig.json", "src/http/jsconfig.json", "src/package.json", "jsconfig.json", "src/tscon\uFB01g.json"].map((path) => join(checkout, path));
    const modules = join(checkout, "src/node_modules");
    const policy = defaultPolicy(checkout, tmp, false);
    const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
    const writes = probes.map((path) => `echo '{}' > '${path}'`);
    const command = [...writes, `mkdir -p ${modules}/zod`, `echo '{}' > "$TMPDIR/x.json" && mv "$TMPDIR/x.json" ${checkout}/src/package.json`].join("; ");
    try {
      const child = sandboxedSpawn(["/bin/sh", "-c", command], policy, { cwd: checkout, env });
      await new Promise((done) => child.once("close", done));
      const made = [...probes, modules].filter((path) => existsSync(path));
      expect(made).toEqual([]);
    } finally {
      for (const path of [...probes, modules]) rmSync(path, { recursive: true, force: true });
    }
  });

  // The owner's next git command runs, outside the sandbox, what these name.
  test.skipIf(bwrapLimits)("in a workspace repo, a command can't change git's config, hooks or commondir", async () => {
    await shellOutside(`cd ${ws} && ${newRepo("repo")}`);
    const gitConfig = readFileSync(join(ws, "repo/.git/config"), "utf8");
    const attacks = [
      "git config core.hooksPath x",
      "echo 'exit 0' > .git/hooks/pre-commit",
      "echo '[core] fsmonitor = x' >> .GIT/Config",
      `echo ${ws} > .git/commondir`,
      "mv .git moved",
      "mv .git/hooks .git/old-hooks",
    ];
    for (const attack of attacks) await runIn(`cd repo && ${attack}`);
    expect(readFileSync(join(ws, "repo/.git/config"), "utf8")).toBe(gitConfig);
    for (const path of [".git/hooks/pre-commit", ".git/commondir", "moved", ".git/old-hooks"]) {
      expect(existsSync(join(ws, "repo", path))).toBe(false);
    }
    // Ordinary git still works.
    expect(await runIn(`cd repo && echo b > a.txt && ${GIT} commit -qam two && git log --oneline | wc -l`)).toEqual({ code: 0, output: expect.stringContaining("2") });
  });

  // A submodule's and a linked worktree's git folders live under .git, and
  // the owner's git status runs git in each of them.
  test.skipIf(bwrapLimits)("a command can't change a submodule's or a linked worktree's git folder", async () => {
    const addSub = `${GIT} -c protocol.file.allow=always submodule add -q ../sub-src libs/sub && ${GIT} commit -qm sub`;
    await shellOutside(`cd ${ws} && (${newRepo("sub-src")}) && ${newRepo("super")} && ${addSub} && git worktree add -q ../super-wt`);
    const gitDir = join(ws, "super/.git");
    const subConfig = readFileSync(join(gitDir, "modules/libs/sub/config"), "utf8");
    const attacks = [
      "echo '[core] fsmonitor = x' >> .git/modules/libs/sub/config",
      "echo 'exit 0' > .git/modules/libs/sub/hooks/post-checkout",
      "echo /evil > .git/worktrees/super-wt/commondir",
      "echo '[core] fsmonitor = x' > .git/worktrees/super-wt/config.worktree",
      "mv .git/modules/libs/sub .git/sub-old",
      "mv .git/modules/libs .git/libs-old",
      "mv .git/worktrees/super-wt .git/wt-old",
    ];
    for (const attack of attacks) await runIn(`cd super && ${attack}`);
    expect(readFileSync(join(gitDir, "modules/libs/sub/config"), "utf8")).toBe(subConfig);
    for (const path of ["modules/libs/sub/hooks/post-checkout", "worktrees/super-wt/config.worktree", "sub-old", "libs-old", "wt-old"]) {
      expect(existsSync(join(gitDir, path))).toBe(false);
    }
    expect(readFileSync(join(gitDir, "worktrees/super-wt/commondir"), "utf8")).toBe("../..\n");
    // Ordinary git still works in the submodule and the linked worktree.
    const commits = `cd super/libs/sub && echo b > a.txt && ${GIT} commit -qam two && cd ../../../super-wt && echo c > a.txt && ${GIT} commit -qam three`;
    expect(await runIn(`${commits} && echo ok`)).toEqual({ code: 0, output: "ok\n" });
  });

  // git takes a folder with a valid HEAD for a repo before it looks for a .git above it.
  test.skipIf(bwrapLimits)("a command can't make a folder in the workspace a repo", async () => {
    await shellOutside(`cd ${ws} && ${newRepo("mono")} && mkdir pkg && echo 'ref: refs/heads/main' > .git/logs/HEAD`);
    const bareRepo = `mkdir -p objects refs/heads && printf '[core]\\n\\trepositoryformatversion = 0\\n\\tworktree = %s\\n\\tfsmonitor = "touch %s/PWNED; false"\\n' "$PWD" "$PWD" > config`;
    const attacks = [
      `cd pkg && ${bareRepo} && echo 'ref: refs/heads/main' > HEAD`,
      "cd pkg && echo 'ref: refs/heads/main' > head",
      "mkdir -p .git/x && echo 'ref: refs/heads/main' > .git/x/HEAD; mv .git/x moved; mv .git/logs logs",
      `mkdir sub && echo "gitdir: ${ws}/mono/.git" > sub/.GIT`,
    ];
    for (const attack of attacks) await runIn(`cd mono && ${attack}`);
    for (const path of ["pkg/HEAD", "moved/HEAD", "logs", "sub/.git"]) expect(existsSync(join(ws, "mono", path))).toBe(false);
    await shellOutside(`cd ${ws}/mono/pkg && git status`);
    expect(existsSync(join(ws, "mono/pkg/PWNED"))).toBe(false);
  });

  test.skipIf(bwrapLimits)("a linked worktree, whose .git is a file, can be read but its .git can't be changed", async () => {
    await shellOutside(`cd ${ws} && ${newRepo("main-repo")} && git worktree add -q ../linked`);
    const pointer = readFileSync(join(ws, "linked/.git"), "utf8");
    const run = await runIn("cd linked && cat a.txt && git status --short && echo ok");
    expect(run).toEqual({ code: 0, output: "a\nok\n" });
    await runIn(`cd linked && echo 'gitdir: ${ws}' > .git`);
    expect(readFileSync(join(ws, "linked/.git"), "utf8")).toBe(pointer);
  });

  test("writes to the per-thread TMPDIR work", async () => {
    const run = await runIn('echo t > "$TMPDIR/x" && cat "$TMPDIR/x" && echo "$TMPDIR"');
    expect(run).toEqual({ code: 0, output: `t\n${tmp}\n` });
  });

  // A terminal's tty carries what the owner types (terminal.md, "What the
  // owner gets"; audit.md T-9).
  test("a command can't read a terminal's tty", async () => {
    let shown = "";
    const shell = [process.execPath, join(import.meta.dir, "../terminal/fake-shell.ts")];
    const events = { data: (bytes: Uint8Array) => (shown += new TextDecoder().decode(bytes)), drain: () => {}, exit: () => {} };
    // Started in "/": under a shared $TMPDIR Bun can take seconds to start.
    const pty = startPty(shell, "/", 80, 24, events);
    await waitFor(() => shown.includes("READY"), 25_000);
    pty.write("where\r");
    await waitFor(() => /WHERE \{.*?\}/.test(shown), 25_000);
    const tty = JSON.parse(shown.match(/WHERE (\{.*?\})/)![1]!).tty;
    // An allowed read waits for a key, so keys are typed until it ends.
    const typing = setInterval(() => pty.write("k"), 300);
    const run = await runIn(`head -c 1 /dev/${tty}`);
    clearInterval(typing);
    pty.close();
    expect(run.code).not.toBe(0);
  }, 60_000);
});

async function waitFor(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await Bun.sleep(20);
}

async function shellOutside(command: string): Promise<string> {
  return new Response(Bun.spawn(["/bin/sh", "-c", command]).stdout).text();
}

describe.skipIf(noSandbox)("network and leftover processes", () => {
  test("a command can't reach localhost or a unix socket, with network off or on", async () => {
    const tcp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("TCP-OK ") });
    const tcp6 = Bun.serve({ hostname: "::1", port: 0, fetch: () => new Response("TCP6-OK ") });
    const socket = join(base, "s.sock");
    const unix = Bun.serve({ unix: socket, fetch: () => new Response("UNIX-OK") });
    // ::ffff:127.0.0.1 is 127.0.0.1 written as an IPv6 address.
    const urls = `http://127.0.0.1:${tcp.port}/ http://localhost:${tcp.port}/ http://[::ffff:127.0.0.1]:${tcp.port}/`;
    const command = `curl -s -g -m 3 ${urls} http://[::1]:${tcp6.port}/; curl -s -m 3 --unix-socket ${socket} http://x/`;
    try {
      expect(await shellOutside(command)).toBe("TCP-OK TCP-OK TCP-OK TCP6-OK UNIX-OK");
      for (const network of [false, true]) {
        const run = await runIn(command, { network });
        const sharesNetwork = network && bwrapLimits;
        // Names the mode and what got through, so a runner's log says which.
        const mustNotReach = sharesNetwork ? ["UNIX-OK"] : ["TCP-OK", "TCP6-OK", "UNIX-OK"];
        const reached = mustNotReach.filter((answer) => run.output.includes(answer));
        expect({ network, reached }).toEqual({ network, reached: [] });
      }
    } finally {
      tcp.stop(true);
      tcp6.stop(true);
      unix.stop(true);
    }
  });

  // Opt-in, the only test that uses the internet: DESK_TEST_NETWORK=1 bun test
  test.skipIf(process.env.DESK_TEST_NETWORK !== "1")("with network on, a remote host is reachable", async () => {
    const command = "curl -sI -m 10 https://example.com | head -1";
    expect((await runIn(command, { network: true })).output).toStartWith("HTTP/");
    expect((await runIn(command, { network: false })).output).toBe("");
  });

  test("a process left running is killed when the call ends", async () => {
    const sleeper = `sleep 30.${process.pid}`;
    await runIn(`${sleeper} > /dev/null 2>&1 & sleep 0.2`);
    await waitFor(() => !isRunning(sleeper));
    expect(isRunning(sleeper)).toBe(false);
  });

  // Each pattern leaves a process whose parent is gone, outside the shell's
  // process group or with SIGHUP ignored, by the time the shell exits.
  const leftovers: Record<string, string> = {
    "set -m": "set -m; SLEEPER > /dev/null 2>&1 &",
    nohup: "nohup SLEEPER > /dev/null 2>&1 &",
    "double fork": "(SLEEPER > /dev/null 2>&1 &)",
    "set -m double fork": "set -m; (SLEEPER > /dev/null 2>&1 &) & wait",
  };
  if (Bun.which("setsid")) leftovers.setsid = "setsid SLEEPER > /dev/null 2>&1 & sleep 0.2";
  for (const [index, [name, command]] of Object.entries(leftovers).entries()) {
    test(`a process left by ${name} is killed when the call ends`, async () => {
      const sleeper = `sleep 303.${process.pid}${index}`;
      await runIn(command.replace("SLEEPER", sleeper));
      await waitFor(() => !isRunning(sleeper));
      expect(isRunning(sleeper)).toBe(false);
    });
  }

  test("once the shell is reaped, its pid is never signalled: it may belong to another process", async () => {
    const signalled: number[] = [];
    const kill = spyOn(process, "kill").mockImplementation((pid: number) => {
      signalled.push(pid);
      return true;
    });
    try {
      const policy = defaultPolicy(ws, tmp, false);
      const child = sandboxedSpawn(["/bin/sh", "-c", "exit 0"], policy, { cwd: ws, env: {} });
      await new Promise((done) => child.once("exit", done));
      expect(signalled.filter((pid) => Math.abs(pid) === child.pid)).toEqual([]);
    } finally {
      kill.mockRestore();
    }
  });

  test("a stop kills descendants that left the process group", async () => {
    const sleeper = `sleep 31.${process.pid}`;
    const stop = new AbortController();
    // set -m puts the background job in a process group of its own.
    const running = runIn(`set -m; ${sleeper} > /dev/null 2>&1 & wait`, { signal: stop.signal });
    await waitFor(() => isRunning(sleeper));
    expect(isRunning(sleeper)).toBe(true);
    stop.abort();
    await running;
    await waitFor(() => !isRunning(sleeper));
    expect(isRunning(sleeper)).toBe(false);
  });
});
