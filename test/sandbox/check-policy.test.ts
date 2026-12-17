// A quality check gets less than run_command: the workspace read-only, no
// network, and two folders of its own (docs/spec/quality.md, DB 3).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFolders, checkPolicy, spawnCheck } from "../../src/sandbox/check-policy.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "./required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-check-policy-")));
const home = join(base, "home");
const ws = join(home, "ws");
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
let mine = { runTmp: "", cacheDir: "" };
let other = { runTmp: "", cacheDir: "" };

beforeAll(() => {
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(ws);
  writeFileSync(join(home, ".ssh", "id_ed25519"), "SSH-SECRET");
  writeFileSync(join(ws, "a.txt"), "hello\n");
  writeFileSync(join(ws, ".env"), "TOKEN=ENV-SECRET\n");
  writeFileSync(join(ws, ".env.example"), "TOKEN=\n");
  process.env.HOME = home;
  mine = checkFolders(ws, `r${process.pid}`, "fake");
  other = checkFolders(ws, `r${process.pid}b`, "fake");
  writeFileSync(join(other.runTmp, "report.xml"), "OTHER-RUN");
});

afterAll(() => {
  process.env.HOME = savedHome;
  for (const folder of [base, mine.runTmp, other.runTmp, mine.cacheDir]) rmSync(folder, { recursive: true, force: true });
});

function runIn(command: string, opts: { ms?: number; signal?: AbortSignal } = {}) {
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: mine.runTmp, CACHE: mine.cacheDir };
  const policy = checkPolicy(ws, mine.runTmp, mine.cacheDir);
  return spawnCheck(["/bin/sh", "-c", command], policy, { cwd: ws, env, deadline: Date.now() + (opts.ms ?? 20_000), signal: opts.signal });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("each run has its own folder, and a workspace's check has one cache", () => {
  expect(mine.runTmp).not.toBe(other.runTmp);
  expect(mine.cacheDir).toBe(other.cacheDir);
  const otherCheck = checkFolders(ws, `r${process.pid}`, "other-check");
  expect(otherCheck.cacheDir).not.toBe(mine.cacheDir);
  for (const folder of [otherCheck.runTmp, otherCheck.cacheDir]) rmSync(folder, { recursive: true });
  expect(() => checkFolders(ws, "../escape", "fake")).toThrow("can't name a folder");
  expect(() => checkFolders(ws, "r1", "a/b")).toThrow("can't name a folder");
});

test("the policy writes only the two folders, hides .env files, and refuses home or a link", () => {
  const policy = checkPolicy(ws, mine.runTmp, mine.cacheDir);
  expect([policy.workspace, ...policy.writable]).toEqual([mine.runTmp, mine.cacheDir]);
  expect(policy.readable).toContain(ws);
  expect(policy.hidden).toContain(join(ws, ".env"));
  expect(policy.hidden).not.toContain(join(ws, ".env.example"));
  expect(policy.network).toBe(false);
  expect(policy.readEnvFiles).toBeUndefined();
  expect(() => checkPolicy(home, mine.runTmp, mine.cacheDir)).toThrow("your home folder");
  expect(() => checkPolicy(ws, home, mine.cacheDir)).toThrow("your home folder");
  symlinkSync(ws, join(base, "link"));
  expect(() => checkPolicy(join(base, "link"), mine.runTmp, mine.cacheDir)).toThrow("is now a link");
});

// macOS lets a check remove its own folder and leave a link at that path.
test("a folder swapped for a link is refused by the policy and made again, never followed", () => {
  const made = checkFolders(ws, `r${process.pid}s`, "swapped");
  for (const folder of [made.runTmp, made.cacheDir]) {
    rmSync(folder, { recursive: true });
    symlinkSync(join(home, ".ssh"), folder);
  }
  expect(() => checkPolicy(ws, made.runTmp, mine.cacheDir)).toThrow("was removed or swapped for a link");
  expect(() => checkPolicy(ws, mine.runTmp, made.cacheDir)).toThrow("was removed or swapped for a link");
  const again = checkFolders(ws, `r${process.pid}s`, "swapped");
  expect(again).toEqual(made);
  for (const folder of [again.runTmp, again.cacheDir]) {
    expect(lstatSync(folder).isDirectory()).toBe(true);
    rmSync(folder, { recursive: true });
  }
  expect(readdirSync(join(home, ".ssh"))).toEqual(["id_ed25519"]);
});

describe.skipIf(noSandbox)("a sandboxed check", () => {
  test("reads the workspace but can't write, remove or add a file there", async () => {
    const run = await runIn("cat a.txt; echo x >> a.txt; rm a.txt; echo new > new.txt; mkdir made");
    expect(run.stdout).toBe("hello\n");
    expect(run.code).not.toBe(0);
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("hello\n");
    expect(existsSync(join(ws, "new.txt")) || existsSync(join(ws, "made"))).toBe(false);
  });

  test("writes its run folder and its cache folder, and no other run's", async () => {
    const outside = join(base, "outside.txt");
    const command = `echo r > $TMPDIR/report.xml && echo c > $CACHE/built; echo x > ${outside}; cat ${other.runTmp}/report.xml; echo y > ${other.runTmp}/planted`;
    const run = await runIn(command);
    expect(readFileSync(join(mine.runTmp, "report.xml"), "utf8")).toBe("r\n");
    expect(readFileSync(join(mine.cacheDir, "built"), "utf8")).toBe("c\n");
    expect(existsSync(outside) || existsSync(join(other.runTmp, "planted"))).toBe(false);
    expect(run.stdout).not.toContain("OTHER-RUN");
  });

  test("can't read ~/.ssh or the workspace's .env, or open a socket", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("TCP-OK") });
    try {
      const run = await runIn(`cat ~/.ssh/id_ed25519; cat .env; cat .env.example; curl -s -m 3 http://127.0.0.1:${server.port}/`);
      expect(run.stdout).toBe("TOKEN=\n");
      expect(run.stderr).not.toContain("SECRET");
    } finally {
      server.stop(true);
    }
  });

  test("is killed at its deadline, with what it started", async () => {
    const started = Date.now();
    const run = await runIn("sleep 30 > /dev/null 2>&1 & echo $! > $TMPDIR/bg.pid; echo before; sleep 30; echo after", { ms: 500 });
    expect(run).toMatchObject({ stdout: "before\n", timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
    const pid = Number(readFileSync(join(mine.runTmp, "bg.pid"), "utf8"));
    for (let i = 0; i < 100 && isAlive(pid); i++) await Bun.sleep(20);
    expect(isAlive(pid)).toBe(false);
  });

  test("is killed when the signal fires, which is not a timeout", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    const run = await runIn("echo before; sleep 30; echo after", { signal: stop.signal });
    expect(run).toMatchObject({ stdout: "before\n", timedOut: false });
    expect(run.code).not.toBe(0);
  });

  test("keeps 4 MiB of what a check prints, and its memory stays near where it started", async () => {
    const megabyte = 1024 * 1024;
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    let peak = before;
    const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
    const run = await runIn(`head -c ${256 * megabyte} /dev/zero`);
    clearInterval(sampler);
    peak = Math.max(peak, process.memoryUsage().rss);
    expect(run.stdout.length).toBe(4 * megabyte);
    expect(peak - before).toBeLessThan(96 * megabyte);
  });

  test("gains nothing on the next run by swapping its cache folder for a link to ~/.ssh", async () => {
    await runIn('rm -rf "$CACHE" && ln -s ~/.ssh "$CACHE"');
    mine = checkFolders(ws, `r${process.pid}`, "fake");
    const next = await runIn('cat "$CACHE/id_ed25519"; echo PLANTED > "$CACHE/authorized_keys"');
    expect(next.stdout).not.toContain("SSH-SECRET");
    expect(existsSync(join(home, ".ssh", "authorized_keys"))).toBe(false);
    expect(lstatSync(mine.cacheDir).isDirectory()).toBe(true);
  });
});
