// The session manager against a stub host that speaks the host's protocol,
// inside the real sandbox. No Chromium is needed.
import { afterAll, afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { identityOf, writeHostEntries } from "../../src/browser/host-pids.ts";
import { type BrowserChat, createSessions, type SessionOptions, type Sessions } from "../../src/browser/sessions.ts";
import { config } from "../../src/config.ts";
import { browsersFolder, sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import type { BrowserView } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const notMac = process.platform !== "darwin";
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-sessions-")));
const home = join(base, "home");
const workspace = join(base, "ws");
mkdirSync(home);
mkdirSync(workspace);
const savedHome = process.env.HOME;
process.env.HOME = home;
const STUB = [process.execPath, "--no-env-file", join(import.meta.dir, "fixtures/stub-host.ts")];
const run = `${process.pid}-${Date.now()}`;

let open: Sessions[] = [];
const threadTemps: string[] = [];
afterEach(async () => {
  await Promise.all(open.map((sessions) => sessions.closeAll()));
  open = [];
});
afterAll(() => {
  process.env.HOME = savedHome;
  for (const folder of threadTemps) rmSync(folder, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

function sessions(options: SessionOptions = {}): Sessions {
  const made = createSessions({ hostArgv: async () => STUB, chromium: "/stub/chrome-headless-shell", pidFile: join(base, `pids-${open.length}.json`), ...options });
  open.push(made);
  return made;
}

function chat(name: string, network = false): BrowserChat {
  const thread = `t-sessions-${name}-${run}`;
  threadTemps.push(threadTempDir(thread));
  return { thread, workspace, network, readEnvFiles: false, localPorts: [] };
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitGone(pid: number) {
  for (let tries = 0; tries < 250 && isAlive(pid); tries++) await Bun.sleep(20);
  return !isAlive(pid);
}

test.skipIf(noSandbox)("two chats get two hosts, each in the browsers folder with the chat's temp folder for Chromium", async () => {
  const browsers = sessions();
  const [a, b] = [chat("a"), chat("b")];
  process.env.ANTHROPIC_API_KEY = "sk-not-for-the-host";
  const [first, second] = await Promise.all([browsers.call(a, "echo", { n: 1 }), browsers.call(b, "env", {})]);
  delete process.env.ANTHROPIC_API_KEY;
  expect(first).toMatchObject({ ok: true, result: { args: { n: 1 } } });
  expect(first.note).toBeUndefined();
  const [pidA, pidB] = [browsers.hostPid(a.thread)!, browsers.hostPid(b.thread)!];
  expect(pidA).not.toBe(pidB);
  expect(await browsers.call(a, "echo", {})).toMatchObject({ ok: true });
  expect(browsers.hostPid(a.thread)).toBe(pidA);

  const tmp = threadTempDir(b.thread);
  expect(second).toMatchObject({ ok: true, result: { cwd: realpathSync(browsersFolder()), TMPDIR: tmp, MAC_CHROMIUM_TMPDIR: tmp } });
  expect(second.ok && second.result.names).not.toContain("ANTHROPIC_API_KEY");

  expect(await browsers.call(b, "fail", {})).toEqual({ ok: false, error: "e7 isn't on the current page.", note: undefined });
  expect(browsers.hostPid(b.thread)).toBe(pidB);
}, 30_000);

const VIEW = { jpeg: "/9j/4AAQ", tabs: [{ id: "t1", url: "https://example.com/", title: "Example" }], current: "t1", network: false };

test.skipIf(noSandbox)("a watcher gets its chat's frames and the close, and keeps the browser from idling out until it stops", async () => {
  const browsers = sessions({ idleMs: 300 });
  const [a, b] = [chat("watched"), chat("watched-other")];
  const views: (BrowserView | null)[] = [];
  // Watching before the browser opens starts the frames as it opens.
  browsers.watch(a.thread, (view) => views.push(view));
  await Promise.all([browsers.call(a, "echo", {}), browsers.call(b, "frame", {})]);
  const pid = browsers.hostPid(a.thread)!;
  await browsers.call(a, "frame", {});
  expect(views).toEqual([VIEW, { ...VIEW, current: "t2" }]);
  await Bun.sleep(1_000);
  expect(browsers.hostPid(a.thread)).toBe(pid);

  browsers.watch(a.thread, undefined);
  expect(await waitGone(pid)).toBe(true);
  expect(views).toHaveLength(2);

  // b's browser idled out meanwhile; the next call opens one that is watched.
  browsers.watch(b.thread, (view) => views.push(view));
  await browsers.call(b, "echo", {});
  await browsers.close(b.thread, "archived");
  expect(views.slice(2)).toEqual([VIEW, null]);
}, 30_000);

test.skipIf(noSandbox)("a frame with anything more than desk reads closes the host", async () => {
  const browsers = sessions();
  const a = chat("bad-frame");
  await browsers.call(a, "echo", {});
  const pid = browsers.hostPid(a.thread)!;
  expect(await browsers.call(a, "bad-frame", {})).toMatchObject({ ok: false, error: "The browser sent desk a reply it couldn't read, so desk closed it." });
  expect(await waitGone(pid)).toBe(true);
}, 30_000);

test.skipIf(noSandbox)("a hung host is killed at its time limit, and the chat's next browser is a new one", async () => {
  const browsers = sessions({ callMs: 500 });
  const a = chat("hung");
  await browsers.call(a, "echo", {});
  const pid = browsers.hostPid(a.thread)!;
  const hung = await browsers.call(a, "hang", {});
  expect(hung).toEqual({ ok: false, error: "The browser didn't answer within 0.5 s, so desk closed it.", note: undefined });
  expect(await waitGone(pid)).toBe(true);
  const next = await browsers.call(a, "echo", {});
  expect(next).toMatchObject({ ok: true, note: "The browser was closed (it didn't answer within 0.5 s); this is a new, empty one." });
  expect(browsers.hostPid(a.thread)).not.toBe(pid);
}, 30_000);

// The host answers one request at a time, so a call's limit can't count the calls ahead of it.
test.skipIf(noSandbox)("concurrent calls wait their turn, and each one's limit starts when it is sent", async () => {
  const browsers = sessions({ callMs: 2_000 });
  const a = chat("queued");
  await browsers.call(a, "echo", {});
  const pid = browsers.hostPid(a.thread)!;
  const both = await Promise.all([browsers.call(a, "slow", { ms: 1_200 }), browsers.call(a, "slow", { ms: 1_200 })]);
  const slept = { ok: true as const, result: { slept: 1_200 }, note: undefined };
  expect(both).toEqual([slept, slept]);
  expect(browsers.hostPid(a.thread)).toBe(pid);
}, 30_000);

test.skipIf(noSandbox)("after concurrent calls, a browser in steady use is never closed as idle", async () => {
  const browsers = sessions({ idleMs: 1_000 });
  const a = chat("busy");
  await browsers.call(a, "echo", {});
  const pid = browsers.hostPid(a.thread)!;
  await Promise.all([browsers.call(a, "echo", { n: 1 }), browsers.call(a, "echo", { n: 2 })]);
  for (let i = 0; i < 15; i++) {
    await Bun.sleep(100);
    expect(await browsers.call(a, "echo", { i })).toMatchObject({ ok: true, note: undefined });
  }
  expect(browsers.hostPid(a.thread)).toBe(pid);
}, 30_000);

test.skipIf(noSandbox)("a malformed or huge reply closes the host", async () => {
  const browsers = sessions();
  for (const op of ["malformed", "huge"]) {
    const a = chat(op);
    await browsers.call(a, "echo", {});
    const pid = browsers.hostPid(a.thread)!;
    expect(await browsers.call(a, op, {})).toMatchObject({ ok: false, error: "The browser sent desk a reply it couldn't read, so desk closed it." });
    expect(browsers.hostPid(a.thread)).toBeUndefined();
    expect(await waitGone(pid)).toBe(true);
  }
}, 30_000);

test.skipIf(noSandbox)("idle and the 3-browser limit close the right browser, and that chat's next result says so", async () => {
  const browsers = sessions({ maxOpen: 3 });
  const [a, b, c, d] = ["a", "b", "c", "d"].map((name) => chat(`limit-${name}`));
  for (const each of [a!, b!, c!]) await browsers.call(each, "echo", {});
  await browsers.call(a!, "echo", {}); // b is now the one idle longest
  const pidB = browsers.hostPid(b!.thread)!;
  expect(await browsers.call(d!, "echo", {})).toMatchObject({ ok: true, note: undefined });
  expect(browsers.hostPid(b!.thread)).toBeUndefined();
  expect([a, c, d].map((each) => browsers.hostPid(each!.thread))).not.toContain(undefined);
  expect(await waitGone(pidB)).toBe(true);
  expect(await browsers.call(b!, "echo", {})).toMatchObject({ ok: true, note: "The browser was closed to make room; this is a new, empty one." });

  const idle = sessions({ idleMs: 300 });
  const e = chat("idle");
  await idle.call(e, "echo", {});
  const pidE = idle.hostPid(e.thread)!;
  expect(await waitGone(pidE)).toBe(true);
  expect(idle.hostPid(e.thread)).toBeUndefined();
  expect(await idle.call(e, "echo", {})).toMatchObject({ ok: true, note: "The browser was closed (idle); this is a new, empty one." });
}, 30_000);

test.skipIf(noSandbox)("a call that needs the network replaces a host started without it; close ends the host", async () => {
  const browsers = sessions();
  const offline = chat("network");
  await browsers.call(offline, "echo", {});
  expect(browsers.hasNetwork(offline.thread)).toBe(false);
  const pid = browsers.hostPid(offline.thread)!;
  expect(await browsers.call({ ...offline, network: true }, "echo", {})).toMatchObject({ ok: true, note: "The browser restarted with the network, which closed its tabs; this is a new, empty one." });
  const withNetwork = browsers.hostPid(offline.thread)!;
  expect(withNetwork).not.toBe(pid);
  expect(browsers.hasNetwork(offline.thread)).toBe(true);
  expect(await waitGone(pid)).toBe(true);
  // Once it has the network, it keeps it.
  await browsers.call(offline, "echo", {});
  expect(browsers.hostPid(offline.thread)).toBe(withNetwork);

  await browsers.close(offline.thread, "stopped");
  expect(isAlive(withNetwork)).toBe(false);
  expect(await browsers.call(offline, "echo", {})).toMatchObject({ ok: true, note: "The browser was closed (stopped); this is a new, empty one." });

  // A close that comes while the browser is still starting doesn't miss it.
  const starting = chat("closed-while-starting");
  const first = browsers.call(starting, "echo", {});
  await browsers.close(starting.thread, "archived");
  expect(browsers.hostPid(starting.thread)).toBeUndefined();
  expect(await first).toMatchObject({ ok: false });
}, 30_000);

// The sandbox policy and the host's file rules are fixed when it starts.
test.skipIf(noSandbox)("a changed workspace, .env switch or local ports restart the browser under the new settings", async () => {
  const browsers = sessions();
  const a = chat("settings");
  const other = join(base, "ws-other");
  mkdirSync(other, { recursive: true });
  const restarted = "The browser restarted under new settings (the workspace, .env files or local ports), which closed its tabs; this is a new, empty one.";
  await browsers.call({ ...a, readEnvFiles: true }, "echo", {});
  let pid = browsers.hostPid(a.thread)!;
  for (const changed of [{ ...a, readEnvFiles: false }, { ...a, localPorts: [5173] }, { ...a, localPorts: [5173], workspace: other }]) {
    expect(await browsers.call(changed, "echo", {})).toMatchObject({ ok: true, note: restarted });
    expect(browsers.hostPid(a.thread)).not.toBe(pid);
    expect(await waitGone(pid)).toBe(true);
    pid = browsers.hostPid(a.thread)!;
  }
  expect(await browsers.call({ ...a, localPorts: [5173], workspace: other }, "echo", {})).toMatchObject({ ok: true, note: undefined });
  expect(browsers.hostPid(a.thread)).toBe(pid);
}, 30_000);

// The host keeps the sandbox it started in (or its lack), so the sandbox's switch changing either way restarts it.
test.skipIf(noSandbox)("turning the sandbox off or back on restarts the browser on its next call", async () => {
  const savedDeskHome = config.home;
  const deskHome = join(base, "desk-home-switch");
  mkdirSync(deskHome);
  config.home = deskHome;
  const restarted = "The browser restarted because the sandbox was turned on or off, which closed its tabs; this is a new, empty one.";
  try {
    const browsers = sessions();
    const a = chat("switch");
    await browsers.call(a, "echo", {});
    let pid = browsers.hostPid(a.thread)!;
    for (const on of [false, true]) {
      writeFileSync(join(deskHome, "permissions.json"), JSON.stringify({ rules: [], sandbox: { on } }));
      expect(await browsers.call(a, "echo", {})).toMatchObject({ ok: true, note: restarted });
      expect(browsers.hostPid(a.thread)).not.toBe(pid);
      expect(await waitGone(pid)).toBe(true);
      pid = browsers.hostPid(a.thread)!;
    }
    expect(await browsers.call(a, "echo", {})).toMatchObject({ ok: true, note: undefined });
    expect(browsers.hostPid(a.thread)).toBe(pid);
  } finally {
    config.home = savedDeskHome;
  }
}, 30_000);

test.skipIf(notMac)("a pid file naming a live, unrelated process kills nothing, and the entry is dropped", async () => {
  const sleeper = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const pidFile = join(base, "unrelated.json");
  const identity = identityOf(sleeper.pid!)!;
  expect(identity).toContain("/sleep");
  writeHostEntries(pidFile, [{ pid: sleeper.pid!, identity: identity.replace(/^\d+/, "1") }, { pid: sleeper.pid!, identity: identity.replace("sleep", "desk") }]);
  sessions({ pidFile });
  expect(isAlive(sleeper.pid!)).toBe(true);
  expect(JSON.parse(readFileSync(pidFile, "utf8"))).toEqual([]);
  sleeper.kill("SIGKILL");
});

test.skipIf(notMac || noSandbox)("an entry that matches a host left running ends that host's session", async () => {
  const pidFile = join(base, "left.json");
  const crashed = sessions({ pidFile });
  const a = chat("left");
  const echoed = await crashed.call(a, "echo", {});
  const pid = crashed.hostPid(a.thread)!;
  const chromium = echoed.ok ? (echoed.result.chromium as number) : 0;
  expect(isAlive(chromium)).toBe(true);
  expect(JSON.parse(readFileSync(pidFile, "utf8"))).toEqual([{ pid, identity: identityOf(pid) }]);

  // As if desk had been killed: the next desk reads the same file.
  sessions({ pidFile });
  expect(await waitGone(pid)).toBe(true);
  expect(await waitGone(chromium)).toBe(true);
  expect(JSON.parse(readFileSync(pidFile, "utf8"))).toEqual([]);
}, 30_000);

// Bun reads .env and bunfig.toml from its working folder. playwright-core's
// folder in the checkout is hidden, as the owner's home hides the checkout, so
// the files it reads at run time must be inside the bundle.
test.skipIf(noSandbox)("in dev mode the bundled host starts inside the sandbox, and no .env or bunfig.toml preload runs", async () => {
  const savedHide = config.hide;
  config.hide = [resolve(import.meta.dir, "../../node_modules/playwright-core")];
  const a = chat("dev");
  const tmp = threadTempDir(a.thread);
  const marker = join(tmp, "preload-ran");
  writeFileSync(join(base, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`);
  for (const folder of [workspace, tmp]) {
    writeFileSync(join(folder, ".env"), "KEY=fake\n");
    writeFileSync(join(folder, "bunfig.toml"), `preload = [${JSON.stringify(join(base, "preload.ts"))}]\n`);
  }
  try {
    const browsers = createSessions({ chromium: join(base, "no-chromium-here"), pidFile: join(base, "dev.json") });
    open.push(browsers);
    const result = await browsers.call(a, "navigate", { url: "https://example.com" });
    // The real host answered: it got as far as launching Chromium, which isn't installed.
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("no-chromium-here") });
    expect(existsSync(marker)).toBe(false);
  } finally {
    config.hide = savedHide;
    for (const folder of [workspace, tmp]) {
      rmSync(join(folder, ".env"));
      rmSync(join(folder, "bunfig.toml"));
    }
  }
}, 60_000);
