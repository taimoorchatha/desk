import { beforeEach, expect, test } from "bun:test";
import { createSignIn, type NoWindowReason, type Peer, type SignIn, type WindowAnswer } from "../../src/http/signin.ts";

type FakeWindow = { asker: string; closed: boolean; answer(given: WindowAnswer): Promise<void> };

const URL = "http://127.0.0.1:4141/api/signin";
let clock: number;
let timers: { at: number; run: () => void }[];
let windows: FakeWindow[];
let sessions: string[];
let peer: Peer;
let peerCheck: Promise<void>; // a test holds the peer check open by replacing this
let windowProblem: NoWindowReason | null;
let signIn: SignIn;

beforeEach(() => {
  clock = 0;
  timers = [];
  windows = [];
  sessions = [];
  windowProblem = null;
  peerCheck = Promise.resolve();
  let nextByte = 0;
  signIn = createSignIn({
    machine: "test-mac",
    user: "owner",
    now: () => clock,
    after: (ms, run) => void timers.push({ at: clock + ms, run }),
    randomBytes: (count) => Uint8Array.from({ length: count }, () => nextByte++ % 256),
    windowProblem: () => windowProblem,
    async checkPeer() {
      await peerCheck;
      return peer;
    },
    showWindow(asker) {
      const { promise, resolve } = Promise.withResolvers<WindowAnswer>();
      // Returns once the machine has handled the answer.
      async function answer(given: WindowAnswer): Promise<void> {
        resolve(given);
        await promise;
      }
      const window = { asker, closed: false, answer };
      windows.push(window);
      return { answer: promise, close: () => void (window.closed = true) };
    },
    newSession: (asker) => ({ cookie: `token-${sessions.push(asker)}`, page: "page-token" }),
  });
});

function advance(ms: number): void {
  clock += ms;
  const due = timers.filter((timer) => timer.at <= clock);
  timers = timers.filter((timer) => timer.at > clock);
  for (const timer of due) timer.run();
}

function start(asker = "Google Chrome", signal?: AbortSignal) {
  peer = { ok: true, asker };
  return signIn.start(new Request(URL, { signal }));
}

async function started(asker?: string) {
  const answer = await start(asker);
  if (answer.status !== 202) throw new Error(`start answered ${answer.status}`);
  return answer.body;
}

test("the right code signs in exactly once, however it is typed", async () => {
  const { id, code, ...shown } = await started();
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  expect(shown).toEqual({ expiresInSec: 120, machine: "test-mac", asker: "Google Chrome" });
  expect(windows[0]!.asker).toBe("Google Chrome");
  expect(signIn.state(id)).toEqual({ state: "waiting" });
  expect(signIn.state("0".repeat(64))).toEqual({ state: "gone" });

  await windows[0]!.answer({ code: ` ${code.slice(0, 2).toLowerCase()}-${code.slice(2)} ` });
  expect(sessions).toEqual([]);
  expect(signIn.state(id)).toEqual({ state: "signed-in", tokens: { cookie: "token-1", page: "page-token" } });
  expect(signIn.state(id)).toEqual({ state: "gone" });
  expect(sessions).toEqual(["Google Chrome"]);
});

test("a wrong code, Don't sign in and a window that can't open each end the request", async () => {
  for (const answer of ["declined", "no-window", { code: "AEIO" }] as const) {
    const { id } = await started();
    await windows.at(-1)!.answer(answer);
    const state = typeof answer === "string" ? answer : "wrong-code";
    expect(signIn.state(id)).toEqual({ state });
    advance(30_000);
    expect(signIn.state(id)).toEqual({ state: "gone" });
  }
  expect(sessions).toEqual([]);
});

test("a second start cancels both, and the first window's late answer signs nothing in", async () => {
  const first = await started();
  expect(await start("Safari")).toEqual({ status: 409, body: { error: "two-requests" } });
  expect(windows.map((window) => window.closed)).toEqual([true]);
  await windows[0]!.answer({ code: first.code });
  expect(signIn.state(first.id)).toEqual({ state: "two-requests" });
  expect(sessions).toEqual([]);
  expect((await start("Safari")).status).toBe(202);
});

test("a right code typed after Cancel signs nothing in", async () => {
  const { id, code } = await started();
  signIn.cancel(id);
  expect(windows[0]!.closed).toBe(true);
  await windows[0]!.answer({ code });
  expect(signIn.state(id)).toEqual({ state: "cancelled" });
  expect(sessions).toEqual([]);
});

test("a window that hangs is closed at 125 s unasked, and a poll sees the time-out at 120 s", async () => {
  await started();
  advance(124_999);
  expect(windows[0]!.closed).toBe(false);
  advance(1);
  expect(windows[0]!.closed).toBe(true);

  const { id } = await started();
  advance(119_999);
  expect(signIn.state(id)).toEqual({ state: "waiting" });
  advance(1);
  expect(signIn.state(id)).toEqual({ state: "timed-out" });
  expect(windows[1]!.closed).toBe(true);
});

test("a right code typed after 120 s signs nothing in, even when nothing has polled since", async () => {
  const { id, code } = await started();
  advance(124_000);
  await windows[0]!.answer({ code });
  expect(signIn.state(id)).toEqual({ state: "timed-out" });
  expect(sessions).toEqual([]);
});

test("3 starts a minute and 12 an hour per asking program", async () => {
  for (let count = 0; count < 3; count++) signIn.cancel((await started()).id);
  expect(await start()).toEqual({ status: 429, body: { error: "too-many", retryInSec: 60 } });
  signIn.cancel((await started("Docker")).id);

  for (let count = 3; count < 12; count++) {
    advance(60_000);
    signIn.cancel((await started()).id);
  }
  advance(60_000);
  expect(await start()).toEqual({ status: 429, body: { error: "too-many", retryInSec: 50 * 60 } });
  expect((await start("Docker")).status).toBe(202);
});

test("a refused peer opens no window and uses up no tries", async () => {
  peer = { ok: false, reason: "other-user" };
  for (let count = 0; count < 5; count++) {
    const answer = await signIn.start(new Request(URL));
    expect(answer).toEqual({ status: 403, body: { error: "not-owner", reason: "other-user", user: "owner" } });
  }
  expect(windows).toEqual([]);
  for (let count = 0; count < 3; count++) signIn.cancel((await started()).id);
});

test("one peer check at a time, and a start aborted during it opens no window", async () => {
  const check = Promise.withResolvers<void>();
  const abort = new AbortController();
  peerCheck = check.promise;
  const aborted = start("Google Chrome", abort.signal);
  expect(await start()).toEqual({ status: 429, body: { error: "busy", retryInSec: 3 } });
  abort.abort();
  check.resolve();
  expect(await aborted).toEqual({ status: 400, body: { error: "aborted" } });
  expect(windows).toEqual([]);
  expect((await start()).status).toBe(202);
});

test("a typed code can't be cancelled by a new start, but sign out everywhere ends it", async () => {
  const { id, code } = await started();
  await windows[0]!.answer({ code });
  expect(await start("Safari")).toEqual({ status: 429, body: { error: "busy", retryInSec: 3 } });
  signIn.endAll();
  expect(signIn.state(id)).toEqual({ state: "cancelled" });
  expect(sessions).toEqual([]);
});

test("with no screen, or no working peer check, desk says so before it checks who asks", async () => {
  windowProblem = "no-peer-check";
  peer = { ok: false, reason: "not-found" };
  const answer = await signIn.start(new Request(URL));
  expect(answer).toEqual({ status: 200, body: { window: false, machine: "test-mac", reason: "no-peer-check" } });
  expect(windows).toEqual([]);
});

test("the code uses only the 20 letters, whatever bytes the random source gives", async () => {
  for (let count = 0; count < 64; count++) {
    const { id, code } = await started(`program ${count}`);
    expect(code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    signIn.cancel(id);
  }
});
