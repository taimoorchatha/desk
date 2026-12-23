// The browser's routes and the bus listener that closes a chat's browser,
// against a stub session manager and a stub installer: nothing here starts
// Chromium or downloads it.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browsersFolder, CHROMIUM_REVISION, type Progress } from "../../src/browser/install.ts";
import { type CallResult, createSessions, type Sessions, type Watcher } from "../../src/browser/sessions.ts";
import { createBrowserRoutes, INSTALL_STATUS } from "../../src/http/browser.ts";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import { appendEvent } from "../../src/store/events.ts";
import type { EventData, ServerFrame } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";
import { startDesk } from "./server.ts";

// A fake home, so browsersFolder() is never the owner's cache.
const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-browser-routes-")));
const savedHome = process.env.HOME;
process.env.HOME = home;
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

function stubSessions() {
  const log = { made: 0, closed: [] as [string, string][], closedAll: 0, watchers: new Map<string, Watcher>(), open: new Set<string>(), network: new Set<string>() };
  const sessions: Sessions = {
    call: async () => ({ ok: false, error: "no browser in this test" }),
    close: async (thread, reason) => {
      log.closed.push([thread, reason]);
      log.open.delete(thread);
    },
    closeAll: async () => void (log.closedAll += 1),
    hostPid: (thread) => (log.open.has(thread) ? 4242 : undefined),
    hasNetwork: (thread) => log.network.has(thread),
    watch: (thread, watcher) => void (watcher ? log.watchers.set(thread, watcher) : log.watchers.delete(thread)),
    takeOver: async () => undefined,
    handBack: async () => undefined,
    input: async () => ({ ok: false, error: "no owner in this test" }),
    ownerHas: () => false,
    waitForOwner: async () => undefined,
    hold: () => () => {},
  };
  return { log, get: () => (log.made++, sessions) };
}

// An install that reports what it is given, and ends when the test says.
function stubInstall() {
  const runs: ((error?: Error) => void)[] = [];
  const install = (onProgress: (progress: Progress) => void) => {
    for (const received of [0, 400_000, 1_200_000]) onProgress({ received, total: 115_141_120 });
    return new Promise<void>((resolve, reject) => runs.push((error) => (error ? reject(error) : resolve())));
  };
  return { install, runs };
}

let desk: ReturnType<typeof startDesk>;
let stub: ReturnType<typeof stubSessions>;
let installer: ReturnType<typeof stubInstall>;
let frames: ServerFrame[];
let thread: string;

function start(signedIn = true) {
  stub = stubSessions();
  installer = stubInstall();
  const browser = { sessions: stub.get, install: installer.install, watchMs: 300 };
  desk = startDesk({ signedIn, extraRoutes: (_guard, deps) => createBrowserRoutes({ ...deps, browser }) });
  frames = [];
  desk.bus.subscribe((frame) => frames.push(frame));
}
beforeEach(async () => {
  start();
  thread = ((await (await desk.api("/api/threads", { workspace: desk.deps.defaults.workspace })).json()) as { id: string }).id;
});
afterEach(() => desk.stop());

const send = (method: string, path: string) => fetch(`http://${desk.host}${path}`, { method, headers: { ...desk.headers, "content-type": "application/json" }, body: "{}" });
const statuses = () => frames.flatMap((frame) => (frame.type === "live.status" ? [[frame.thread, frame.text]] : []));
const views = () => frames.flatMap((frame) => (frame.type === "live.browser" ? [[frame.thread, frame.view]] : []));
function publish<T extends keyof EventData>(type: T, data: EventData[T], id = thread) {
  desk.bus.publish({ type: "event", event: appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type, data }) });
}

test("the session manager is made with the routes, so a crashed desk's leftover browsers end as desk starts", () => {
  expect(stub.log.made).toBeGreaterThan(0);
});

test("every route refuses a browser that isn't signed in, and does nothing", async () => {
  desk.stop();
  start(false);
  const made = stub.log.made;
  const routes: [string, string][] = [["GET", "/api/browser"], ["POST", "/api/browser/install"], ["DELETE", "/api/browser"], ["POST", "/api/threads/t1/browser/watch"], ["POST", "/api/threads/t1/browser/close"]];
  for (const [method, path] of routes) {
    const res = method === "GET" ? await desk.api(path) : await send(method, path);
    expect([method, path, res.status, res.headers.get("cache-control")]).toEqual([method, path, 401, "no-store"]);
  }
  expect([installer.runs.length, stub.log.closedAll, stub.log.watchers.size, stub.log.made]).toEqual([0, 0, 0, made]);
});

test("install answers at once, reports progress as live.status frames, and refuses while one runs", async () => {
  const before = await (await desk.api("/api/browser")).json();
  expect(before).toMatchObject({ installed: false, version: null, diskBytes: 200_000_000, installing: false, error: null });
  expect(before.downloadBytes).toBeGreaterThan(100_000_000);

  const first = await send("POST", "/api/browser/install");
  expect([first.status, await first.json()]).toEqual([202, { installing: true }]);
  const second = await send("POST", "/api/browser/install");
  expect([second.status, await second.text()]).toEqual([409, "Chromium is already being installed."]);
  expect(installer.runs).toHaveLength(1);
  expect((await send("DELETE", "/api/browser")).status).toBe(409);
  expect(await (await desk.api("/api/browser")).json()).toMatchObject({ installing: true });

  installer.runs[0]!();
  await Bun.sleep(10);
  const name = INSTALL_STATUS.thread;
  expect(statuses()).toEqual([
    [name, "Downloading Chromium: 0 of 115 MB"],
    [name, "Downloading Chromium: 1 of 115 MB"],
    [name, "Installed: Chrome for Testing 161.0.8219.4"],
  ]);
  expect(await (await desk.api("/api/browser")).json()).toMatchObject({ installing: false, error: null });

  // A failed install says why, and the owner can press Install again.
  expect((await send("POST", "/api/browser/install")).status).toBe(202);
  installer.runs[1]!(new Error("download does not match the pinned SHA-256"));
  await Bun.sleep(10);
  expect(statuses().at(-1)).toEqual([name, "The install failed: download does not match the pinned SHA-256"]);
  expect(await (await desk.api("/api/browser")).json()).toMatchObject({ installing: false, error: "download does not match the pinned SHA-256" });
});

test("removing Chromium closes every chat's browser", async () => {
  const folder = join(browsersFolder(), `chromium-headless-shell-${CHROMIUM_REVISION}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, ".desk-installed"), "161.0.8219.4\n");
  expect(await (await desk.api("/api/browser")).json()).toMatchObject({ installed: true, version: "Chrome for Testing 161.0.8219.4" });

  const res = await send("DELETE", "/api/browser");
  expect([res.status, await res.json()]).toEqual([200, { installed: false }]);
  expect(stub.log.closedAll).toBe(1);
  expect(existsSync(folder)).toBe(false);
  expect(await (await desk.api("/api/browser")).json()).toMatchObject({ installed: false });
});

// Real sessions, with the stub host inside the sandbox. Another chat's call
// that comes while Remove closes the open browsers must find Chromium gone,
// not start a browser that nothing closes.
test.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("a browser call while Remove closes the others starts nothing", async () => {
  const folder = join(browsersFolder(), `chromium-headless-shell-${CHROMIUM_REVISION}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, ".desk-installed"), "161.0.8219.4\n");
  const workspace = join(home, "ws");
  mkdirSync(workspace, { recursive: true });
  const stubHost = [process.execPath, "--no-env-file", join(import.meta.dir, "../browser/fixtures/stub-host.ts")];
  const real = createSessions({ hostArgv: async () => stubHost, pidFile: join(home, "pids.json") });
  const chat = (name: string) => ({ thread: `t-remove-${name}-${process.pid}`, workspace, network: false, readEnvFiles: false, localPorts: [] });
  const [first, late] = [chat("first"), chat("late")];
  let lateCall: Promise<CallResult> | undefined;
  const closeAll = async () => {
    const closing = real.closeAll();
    // Past the moment closeAll looks for open browsers, before they are closed.
    await Bun.sleep(1);
    lateCall = real.call(late, "echo", {});
    await closing;
  };
  const sessions = { ...real, closeAll };
  desk.stop();
  desk = startDesk({ extraRoutes: (_guard, deps) => createBrowserRoutes({ ...deps, browser: { sessions: () => sessions } }) });
  try {
    expect(await real.call(first, "echo", {})).toMatchObject({ ok: true });
    const res = await send("DELETE", "/api/browser");
    expect([res.status, await res.json()]).toEqual([200, { installed: false }]);
    expect(await lateCall).toMatchObject({ ok: false, error: expect.stringMatching(/^The browser isn't installed/) });
    expect([existsSync(folder), real.hostPid(first.thread), real.hostPid(late.thread)]).toEqual([false, undefined, undefined]);
  } finally {
    await real.closeAll();
    for (const each of [first, late]) rmSync(threadTempDir(each.thread), { recursive: true, force: true });
  }
}, 20_000);

test("Stop, archive and a move each close the chat's browser; a reply that simply ends doesn't", () => {
  publish("execution.ended", { executionId: "x1", outcome: "done" });
  publish("thread.archived", { archived: false });
  expect(stub.log.closed).toEqual([]);
  publish("execution.ended", { executionId: "x2", outcome: "stopped" });
  publish("thread.archived", { archived: true });
  publish("thread.workspace_changed", { workspace: "/tmp/elsewhere", previous: desk.deps.defaults.workspace, by: "owner" });
  expect(stub.log.closed).toEqual([
    [thread, "the chat was stopped"],
    [thread, "the chat was archived"],
    [thread, "the chat moved to another folder"],
  ]);
});

test("leaving YOLO + network closes a browser that has the network, and nothing else does", () => {
  stub.log.network.add(thread);
  publish("perm.mode_changed", { mode: "yolo", by: "owner", capTokens: 1000 });
  publish("perm.mode_changed", { mode: "default", by: "owner" });
  expect(stub.log.closed).toEqual([]);

  publish("perm.mode_changed", { mode: "yolo_network", by: "owner", capTokens: 1000 });
  publish("perm.mode_changed", { mode: "yolo_network", by: "owner", pinned: true });
  expect(stub.log.closed).toEqual([]);
  publish("perm.mode_changed", { mode: "yolo", by: "owner" });
  expect(stub.log.closed).toEqual([[thread, "YOLO + network ended"]]);

  // A browser started without the network has nothing to lose.
  stub.log.network.delete(thread);
  publish("perm.mode_changed", { mode: "yolo_network", by: "owner" });
  publish("perm.mode_changed", { mode: "default", by: "cap" });
  expect(stub.log.closed).toHaveLength(1);
});

test("watching sends the browser's frames as live.browser, keeps going while renewed, and expires", async () => {
  expect((await send("POST", "/api/threads/nope/browser/watch")).status).toBe(404);
  const first = await send("POST", `/api/threads/${thread}/browser/watch`);
  expect([first.status, await first.json()]).toEqual([200, { open: false, network: false, owner: false }]);
  const watcher = stub.log.watchers.get(thread)!;
  const view = { jpeg: "/9j/4AAQ", tabs: [{ id: "t1", url: "https://example.com/<b>", title: "<script>" }], current: "t1", network: true };
  watcher(view);
  watcher(null);
  expect(views()).toEqual([[thread, view], [thread, null]]);

  // Renewed within 300 ms, twice: still watched after 450 ms, with the same watcher.
  stub.log.open.add(thread);
  stub.log.network.add(thread);
  await Bun.sleep(150);
  expect(await (await send("POST", `/api/threads/${thread}/browser/watch`)).json()).toEqual({ open: true, network: true, owner: false });
  await Bun.sleep(150);
  await send("POST", `/api/threads/${thread}/browser/watch`);
  await Bun.sleep(150);
  expect(stub.log.watchers.get(thread)).toBe(watcher);
  await Bun.sleep(400);
  expect(stub.log.watchers.has(thread)).toBe(false);
});

test("Close closes the chat's browser and says whether one was open", async () => {
  expect((await send("POST", "/api/threads/nope/browser/close")).status).toBe(404);
  expect(await (await send("POST", `/api/threads/${thread}/browser/close`)).json()).toEqual({ closed: false });
  stub.log.open.add(thread);
  expect(await (await send("POST", `/api/threads/${thread}/browser/close`)).json()).toEqual({ closed: true });
  expect(stub.log.closed).toEqual([
    [thread, "the owner closed it"],
    [thread, "the owner closed it"],
  ]);
});
