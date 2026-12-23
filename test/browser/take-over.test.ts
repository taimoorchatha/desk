// The owner's turn at a chat's browser in the session manager (GitHub issue
// #109): the agent's calls wait, the owner's input goes only to a browser the
// owner has taken, and handing back leaves the agent one note. Against the
// stub host, inside the real sandbox; no Chromium is needed.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserChat, type CallResult, createSessions, type SessionOptions, type Sessions } from "../../src/browser/sessions.ts";
import { createBrowserTools } from "../../src/browser/tools.ts";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import type { BrowserView } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-take-over-")));
const workspace = join(base, "ws");
mkdirSync(join(base, "home"));
mkdirSync(workspace);
const savedHome = process.env.HOME;
process.env.HOME = join(base, "home");
const STUB = [process.execPath, "--no-env-file", join(import.meta.dir, "fixtures/stub-host.ts")];
const run = `${process.pid}-${Date.now()}`;
const SECRET = "hunter2-the-owners-own";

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

function chat(name: string): BrowserChat {
  const thread = `t-take-over-${name}-${run}`;
  threadTemps.push(threadTempDir(thread));
  return { thread, workspace, network: false, readEnvFiles: false, localPorts: [] };
}

// Whether the promise has settled within a moment.
async function settled(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([promise.then(() => true), Bun.sleep(300).then(() => false)]);
}

test.skipIf(noSandbox)("an agent's call waits while the owner has the browser, then goes on with one note that never holds what the owner typed", async () => {
  const browsers = sessions();
  const a = chat("wait");
  await browsers.call(a, "echo", {});
  let held = 0;
  expect(await browsers.takeOver(a.thread, () => (held += 1))).toBeUndefined();
  expect(browsers.ownerHas(a.thread)).toBe(true);

  const waiting = browsers.call(a, "echo", { n: 2 });
  expect(await settled(waiting)).toBe(false);
  expect(held).toBe(1);
  expect(await browsers.input(a.thread, { kind: "text", text: SECRET })).toMatchObject({ ok: true, result: { done: true } });
  expect(await browsers.input(a.thread, { kind: "key", key: "Enter" })).toMatchObject({ ok: true });

  expect(await browsers.handBack(a.thread)).toBeUndefined();
  const resumed = (await waiting) as CallResult;
  expect(resumed).toMatchObject({ ok: true, result: { args: { n: 2 } } });
  // The address without its query: a sign-in's code and a search stay out.
  expect(resumed.note).toBe("The owner used the browser: now on https://example.com/signed-in");
  expect(JSON.stringify(resumed)).not.toContain(SECRET);
  expect(browsers.ownerHas(a.thread)).toBe(false);
  // One note: the call after has none, and runs at once.
  const after = await browsers.call(a, "inputs", {});
  expect(after).toMatchObject({ ok: true, result: { inputs: 2 } });
  expect(after.note).toBeUndefined();
}, 30_000);

test.skipIf(noSandbox)("input is refused while the owner hasn't taken over, and an agent's call can never send it", async () => {
  const browsers = sessions();
  const a = chat("refused");
  const notTaken = { ok: false as const, error: "The owner hasn't taken over this chat's browser." };
  expect(await browsers.takeOver(a.thread, () => {})).toBe("No browser is open in this chat.");
  expect(await browsers.input(a.thread, { kind: "text", text: SECRET })).toEqual(notTaken);
  await browsers.call(a, "echo", {});
  expect(await browsers.input(a.thread, { kind: "text", text: SECRET })).toEqual(notTaken);
  expect(await browsers.call(a, "input", { kind: "text", text: SECRET })).toEqual({ ok: false, error: "input is the owner's alone." });
  expect(await browsers.call(a, "owner", { on: true })).toEqual({ ok: false, error: "owner is the owner's alone." });
  expect(await browsers.handBack(a.thread)).toBe("The owner hasn't taken over this chat's browser.");

  await browsers.takeOver(a.thread, () => {});
  await browsers.handBack(a.thread);
  expect(await browsers.input(a.thread, { kind: "key", key: "Tab" })).toEqual(notTaken);
  // Nothing refused here reached the page.
  expect(await browsers.call(a, "inputs", {})).toMatchObject({ ok: true, result: { inputs: 0 } });
}, 30_000);

test.skipIf(noSandbox)("Stop ends an agent's wait, and a closed browser ends the owner's turn", async () => {
  const browsers = sessions();
  const a = chat("stop");
  await browsers.call(a, "echo", {});
  await browsers.takeOver(a.thread, () => {});
  const stop = new AbortController();
  const stopped = browsers.call({ ...a, signal: stop.signal }, "echo", {});
  expect(await settled(stopped)).toBe(false);
  stop.abort();
  expect(await stopped).toEqual({ ok: false, error: "The chat was stopped while the owner had the browser." });

  const waiting = browsers.call(a, "echo", { n: 3 });
  expect(await settled(waiting)).toBe(false);
  await browsers.close(a.thread, "the owner closed it");
  expect(browsers.ownerHas(a.thread)).toBe(false);
  expect(await browsers.input(a.thread, { kind: "key", key: "Enter" })).toMatchObject({ ok: false });
  // The waiting call goes on in a new, empty browser, and says so.
  expect(await waiting).toMatchObject({ ok: true, note: "The browser was closed (the owner closed it); this is a new, empty one." });
}, 30_000);

test.skipIf(noSandbox)("the owner's view says the owner has the browser, until hand back", async () => {
  const browsers = sessions();
  const a = chat("view");
  const views: (BrowserView | null)[] = [];
  browsers.watch(a.thread, (view) => views.push(view));
  await browsers.call(a, "echo", {});
  expect(views.at(-1)).not.toHaveProperty("owner");
  await browsers.takeOver(a.thread, () => {});
  await Bun.sleep(200);
  expect(views.at(-1)).toMatchObject({ owner: true });
  await browsers.handBack(a.thread);
  await browsers.call(a, "frame", {});
  expect(views.at(-1)).not.toHaveProperty("owner");
}, 30_000);

test.skipIf(noSandbox)("the agent's browser_close waits for the owner's turn too, and Stop ends that wait", async () => {
  const browsers = sessions();
  const a = chat("close");
  const close = createBrowserTools({ sessions: () => browsers, localPorts: () => [] }).find((tool) => tool.name === "browser_close")!;
  const ctxOf = (signal: AbortSignal) => ({ workspace, thread: a.thread, signal, seen: new Map() });
  await browsers.call(a, "echo", {});
  let held = 0;
  await browsers.takeOver(a.thread, () => (held += 1));
  const stop = new AbortController();
  const stopped = close.run({}, ctxOf(stop.signal));
  expect(await settled(stopped)).toBe(false);
  stop.abort();
  expect(await stopped).toEqual({ output: "The chat was stopped while the owner had the browser.", isError: true });
  expect(browsers.ownerHas(a.thread)).toBe(true);

  const closing = close.run({}, ctxOf(new AbortController().signal));
  expect(await settled(closing)).toBe(false);
  expect(held).toBe(2);
  // The owner's sign-in goes on while the agent waits.
  expect(await browsers.input(a.thread, { kind: "key", key: "Enter" })).toMatchObject({ ok: true });
  await browsers.handBack(a.thread);
  expect((await closing).output).toBe("Closed the browser. The next browser call starts a new, empty one.");
  expect(browsers.hostPid(a.thread)).toBeUndefined();
}, 30_000);

test.skipIf(noSandbox)("the browser stays open while the agent's take-over ask waits, and idles out again once it is answered", async () => {
  const browsers = sessions({ idleMs: 300 });
  const a = chat("ask-idle");
  const type = createBrowserTools({ sessions: () => browsers, localPorts: () => [] }).find((tool) => tool.name === "browser_type")!;
  await browsers.call(a, "echo", {});
  let tookOver: string | undefined = "not tried";
  // The owner comes to the card well past the idle time, takes over and hands back.
  const ask = async () => {
    await Bun.sleep(1_000);
    tookOver = await browsers.takeOver(a.thread, () => {});
    setTimeout(() => void browsers.handBack(a.thread), 100);
    return true;
  };
  const result = await type.run({ askOwner: "Please sign in here, then hand back" }, { workspace, thread: a.thread, signal: new AbortController().signal, seen: new Map(), ask });
  expect(tookOver).toBeUndefined();
  expect(result.output).toContain("The owner handed the browser back.");
  await Bun.sleep(700);
  expect(browsers.hostPid(a.thread)).toBeUndefined();
}, 30_000);

test.skipIf(noSandbox)("the browser limit never closes one the owner has or is asked to take over", async () => {
  const browsers = sessions({ maxOpen: 1 });
  const [a, b] = [chat("room-a"), chat("room-b")];
  const full = "desk keeps at most 1 browsers open, and the owner has or is asked to take over each of them, so desk opened no other. Try again once the owner hands one back.";
  await browsers.call(a, "echo", {});
  await browsers.takeOver(a.thread, () => {});
  expect(await browsers.call(b, "echo", {})).toEqual({ ok: false, error: full });
  expect(browsers.ownerHas(a.thread)).toBe(true);
  expect(await browsers.input(a.thread, { kind: "key", key: "Enter" })).toMatchObject({ ok: true });
  await browsers.handBack(a.thread);

  // An ask waiting for the owner holds the browser the same way.
  const release = browsers.hold(a.thread);
  expect(await browsers.call(b, "echo", {})).toEqual({ ok: false, error: full });
  release();
  expect(await browsers.call(b, "echo", {})).toMatchObject({ ok: true });
  expect(browsers.hostPid(a.thread)).toBeUndefined();
}, 30_000);

test.skipIf(noSandbox)("with room to make elsewhere, the limit closes another chat's browser, not the owner's", async () => {
  const browsers = sessions({ maxOpen: 2 });
  const [a, b, c] = [chat("room2-a"), chat("room2-b"), chat("room2-c")];
  await browsers.call(a, "echo", {});
  await browsers.call(c, "echo", {});
  await browsers.takeOver(a.thread, () => {});
  expect(await browsers.call(b, "echo", {})).toMatchObject({ ok: true });
  expect(browsers.ownerHas(a.thread)).toBe(true);
  expect(browsers.hostPid(a.thread)).toBeDefined();
  await Bun.sleep(100);
  expect(browsers.hostPid(c.thread)).toBeUndefined();
}, 30_000);

test.skipIf(noSandbox)("two hand-backs at once share one, so the agent gets one note", async () => {
  const browsers = sessions();
  const a = chat("double");
  const NOTE = "The owner used the browser: now on https://example.com/signed-in";
  await browsers.call(a, "echo", {});
  await browsers.takeOver(a.thread, () => {});
  expect(await Promise.all([browsers.handBack(a.thread), browsers.handBack(a.thread)])).toEqual([undefined, undefined]);
  expect((await browsers.call(a, "echo", {})).note).toBe(NOTE);

  // With an agent's call waiting: one note on it, none on the call after.
  await browsers.takeOver(a.thread, () => {});
  const waiting = browsers.call(a, "echo", { n: 1 });
  expect(await settled(waiting)).toBe(false);
  await Promise.all([browsers.handBack(a.thread), browsers.handBack(a.thread)]);
  expect((await waiting).note).toBe(NOTE);
  expect((await browsers.call(a, "echo", { n: 2 })).note).toBeUndefined();
  expect(await browsers.handBack(a.thread)).toBe("The owner hasn't taken over this chat's browser.");
}, 30_000);
