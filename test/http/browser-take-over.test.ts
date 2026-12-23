// The owner's turn at a chat's browser through desk's routes (GitHub issue
// #109): take over, input, hand back. Only the owner's session reaches them,
// input is refused unless the owner has the browser, and nothing the owner
// types is stored, published or answered.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OwnerInput } from "../../src/browser/owner-input.ts";
import { createSessions, type Sessions } from "../../src/browser/sessions.ts";
import { createBrowserRoutes } from "../../src/http/browser.ts";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import type { ServerFrame } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";
import { startDesk } from "./server.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-take-over-routes-")));
const savedHome = process.env.HOME;
process.env.HOME = home;
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const SECRET = "hunter2-typed-by-the-owner";

// A session manager whose owner's turn the test drives.
function stubSessions() {
  const log = { open: new Set<string>(), owner: new Set<string>(), inputs: [] as OwnerInput[], onHeld: new Map<string, () => void>(), watched: new Set<string>() };
  const sessions: Sessions = {
    call: async () => ({ ok: false, error: "no browser in this test" }),
    close: async () => {},
    closeAll: async () => {},
    hostPid: (thread) => (log.open.has(thread) ? 4242 : undefined),
    hasNetwork: () => false,
    watch: (thread, watcher) => void (watcher ? log.watched.add(thread) : log.watched.delete(thread)),
    takeOver: async (thread, onHeld) => {
      if (!log.open.has(thread)) return "No browser is open in this chat.";
      log.owner.add(thread);
      log.onHeld.set(thread, onHeld);
    },
    handBack: async (thread) => (log.owner.delete(thread) ? undefined : "The owner hasn't taken over this chat's browser."),
    input: async (thread, input) => {
      if (!log.owner.has(thread)) return { ok: false, error: "The owner hasn't taken over this chat's browser." };
      log.inputs.push(input);
      return { ok: true, result: { done: true } };
    },
    ownerHas: (thread) => log.owner.has(thread),
    waitForOwner: async () => undefined,
    hold: () => () => {},
  };
  return { log, sessions };
}

let desk: ReturnType<typeof startDesk>;
let stub: ReturnType<typeof stubSessions>;
let frames: ServerFrame[];
let thread: string;

function start(signedIn = true, sessions?: Sessions) {
  stub = stubSessions();
  const browser = { sessions: () => sessions ?? stub.sessions, install: async () => {}, watchMs: 300 };
  desk = startDesk({ signedIn, extraRoutes: (_guard, deps) => createBrowserRoutes({ ...deps, browser }) });
  frames = [];
  desk.bus.subscribe((frame) => frames.push(frame));
}
async function newThread() {
  thread = ((await (await desk.api("/api/threads", { workspace: desk.deps.defaults.workspace })).json()) as { id: string }).id;
}
beforeEach(async () => {
  start();
  await newThread();
});
afterEach(() => desk.stop());

const post = (path: string, body: unknown = {}) => fetch(`http://${desk.host}${path}`, { method: "POST", headers: { ...desk.headers, "content-type": "application/json" }, body: JSON.stringify(body) });
const answer = async (res: Response) => [res.status, res.headers.get("content-type")?.startsWith("application/json") ? await res.json() : await res.text()];
const everything = () => JSON.stringify([frames, desk.db.query("SELECT raw FROM events").all()]);

test("taking over, input and handing back need the owner's session", async () => {
  desk.stop();
  start(false);
  stub.log.open.add("t1");
  for (const path of ["take", "hand-back", "input"]) {
    const res = await post(`/api/threads/t1/browser/${path}`, { kind: "text", text: SECRET });
    expect([path, res.status]).toEqual([path, 401]);
  }
  expect([stub.log.owner.size, stub.log.inputs]).toEqual([0, []]);
});

test("input is refused until the owner takes over, and again after hand back", async () => {
  stub.log.open.add(thread);
  const typed = { kind: "text" as const, text: SECRET };
  expect(await answer(await post(`/api/threads/${thread}/browser/input`, typed))).toEqual([409, "The owner hasn't taken over this chat's browser."]);
  expect(await answer(await post(`/api/threads/${thread}/browser/take`))).toEqual([200, { owner: true }]);
  expect(await answer(await post(`/api/threads/${thread}/browser/input`, typed))).toEqual([200, { done: true }]);
  expect(await answer(await post(`/api/threads/${thread}/browser/input`, { kind: "click", x: 10, y: 20 }))).toEqual([200, { done: true }]);
  expect(await answer(await post(`/api/threads/${thread}/browser/hand-back`))).toEqual([200, { owner: false }]);
  expect(await answer(await post(`/api/threads/${thread}/browser/input`, typed))).toEqual([409, "The owner hasn't taken over this chat's browser."]);
  expect(await answer(await post(`/api/threads/${thread}/browser/hand-back`))).toEqual([409, "The owner hasn't taken over this chat's browser."]);
  expect(stub.log.inputs).toEqual([typed, { kind: "click", x: 10, y: 20 }]);
  expect(everything()).not.toContain(SECRET);
});

test("a bad input is refused without repeating it, and take over needs an open browser", async () => {
  stub.log.open.add(thread);
  await post(`/api/threads/${thread}/browser/take`);
  const bad = await answer(await post(`/api/threads/${thread}/browser/input`, { kind: "text", text: SECRET, extra: SECRET }));
  expect(bad).toEqual([400, "desk takes one input: a click, text, a paste, a key, a wheel scroll, back, forward, reload or an address."]);
  expect(stub.log.inputs).toEqual([]);
  expect((await post("/api/threads/nope/browser/take")).status).toBe(404);

  stub.log.open.delete(thread);
  stub.log.owner.clear();
  expect(await answer(await post(`/api/threads/${thread}/browser/take`))).toEqual([409, "No browser is open in this chat."]);
});

test("a held call's reply says the owner has the browser, until hand back", async () => {
  stub.log.open.add(thread);
  await post(`/api/threads/${thread}/browser/take`);
  expect(stub.log.watched.has(thread)).toBe(true);
  // No reply runs: nothing to say it on.
  stub.log.onHeld.get(thread)!();
  desk.snapshots.push({ type: "live.snapshot", thread, executionId: "x7", text: "" });
  stub.log.onHeld.get(thread)!();
  await post(`/api/threads/${thread}/browser/hand-back`);
  const statuses = frames.flatMap((frame) => (frame.type === "live.status" ? [[frame.thread, frame.executionId, frame.text]] : []));
  expect(statuses).toEqual([
    [thread, "x7", "The owner has the browser"],
    [thread, "x7", ""],
  ]);
});

test("a watch that lapses while the owner has the browser hands it back", async () => {
  stub.log.open.add(thread);
  await post(`/api/threads/${thread}/browser/take`);
  expect(await (await post(`/api/threads/${thread}/browser/watch`)).json()).toEqual({ open: true, network: false, owner: true });
  await Bun.sleep(450);
  expect([stub.log.watched.has(thread), stub.log.owner.has(thread)]).toEqual([false, false]);
});

// Real sessions with the stub host inside the sandbox: what the owner types
// reaches the host, and neither the log, the bus nor the agent's note has it.
test.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("what the owner types is never stored, published or told to the agent", async () => {
  const workspace = join(home, "ws");
  mkdirSync(workspace, { recursive: true });
  const stubHost = [process.execPath, "--no-env-file", join(import.meta.dir, "../browser/fixtures/stub-host.ts")];
  const real = createSessions({ hostArgv: async () => stubHost, chromium: "/stub/chrome-headless-shell", pidFile: join(home, "pids.json") });
  desk.stop();
  start(true, real);
  await newThread();
  const chat = { thread, workspace, network: false, readEnvFiles: false, localPorts: [] };
  try {
    expect(await real.call(chat, "echo", {})).toMatchObject({ ok: true });
    expect((await post(`/api/threads/${thread}/browser/take`)).status).toBe(200);
    const waiting = real.call(chat, "echo", {});
    expect((await post(`/api/threads/${thread}/browser/input`, { kind: "text", text: SECRET })).status).toBe(200);
    expect((await post(`/api/threads/${thread}/browser/hand-back`)).status).toBe(200);
    const resumed = await waiting;
    expect(resumed.note).toBe("The owner used the browser: now on https://example.com/signed-in");
    expect(await real.call(chat, "inputs", {})).toMatchObject({ ok: true, result: { inputs: 1 } });
    expect(JSON.stringify(resumed) + everything()).not.toContain(SECRET);
  } finally {
    await real.closeAll();
    rmSync(threadTempDir(thread), { recursive: true, force: true });
  }
}, 20_000);
