// The sign-in routes over real HTTP, as a signed-out browser reaches them: the
// real guard and the real request machine, with a fake peer check and window.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Guard } from "../../src/http/guard.ts";
import { createSignIn, createSignInRoutes, type NoWindowReason, type Peer, type WindowAnswer } from "../../src/http/signin.ts";
import { startDesk } from "./server.ts";

type FakeWindow = { closed: boolean; answer(given: WindowAnswer): Promise<void> };
const ROUTES = ["/api/signin", "/api/signin/state", "/api/signin/cancel"];
const CHROME: Peer = { ok: true, asker: "Google Chrome" };

let desk: ReturnType<typeof startDesk>;
let guard: Guard;
let windows: FakeWindow[];
let peer: Peer;
let windowProblem: NoWindowReason | null;

function showWindow() {
  const { promise, resolve } = Promise.withResolvers<WindowAnswer>();
  // Returns once the machine has handled the answer.
  async function answer(given: WindowAnswer): Promise<void> {
    resolve(given);
    await promise;
  }
  const window = { closed: false, answer };
  windows.push(window);
  return { answer: promise, close: () => void (window.closed = true) };
}

function signInRoutes(guard: Guard) {
  const signIn = createSignIn({
    machine: "test-mac",
    user: "owner",
    now: Date.now,
    after: () => {},
    randomBytes: (count) => crypto.getRandomValues(new Uint8Array(count)),
    windowProblem: () => windowProblem,
    checkPeer: async () => peer,
    showWindow,
    newSession: (asker) => guard.newWindowSession(asker),
  });
  return createSignInRoutes(guard, signIn);
}

beforeEach(() => {
  windows = [];
  peer = CHROME;
  windowProblem = null;
  desk = startDesk({ signedIn: false, extraRoutes: signInRoutes });
  guard = desk.deps.guard;
});

afterEach(() => desk.stop());

// A POST from desk's own page, with no cookie: the browser isn't signed in yet.
function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const own = { host: desk.host, origin: `http://${desk.host}`, "content-type": "application/json" };
  return fetch(`http://${desk.host}${path}`, { method: "POST", headers: { ...own, ...headers }, body: JSON.stringify(body) });
}

async function started(): Promise<{ id: string; code: string }> {
  const answer = await post("/api/signin", {});
  expect(answer.status).toBe(202);
  return (await answer.json()) as { id: string; code: string };
}

async function stateOf(id: string) {
  const answer = await post("/api/signin/state", { id });
  return { body: await answer.json(), cookie: answer.headers.get("set-cookie") };
}

const threadsWith = (cookie: string) => fetch(`http://${desk.host}/api/threads`, { headers: { host: desk.host, cookie } });

test("a signed-out browser signs in: the cookie comes once, with the poll after the right code", async () => {
  const start = await post("/api/signin", {});
  expect(start.status).toBe(202);
  expect(start.headers.get("x-frame-options")).toBe("DENY");
  const { id, code, ...shown } = (await start.json()) as { id: string; code: string };
  expect(shown).toEqual({ expiresInSec: 120, machine: "test-mac", asker: "Google Chrome" });
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  expect(await stateOf(id)).toEqual({ body: { state: "waiting" }, cookie: null });
  await windows[0]!.answer({ code });
  const signedIn = await stateOf(id);
  // The token is in the HttpOnly cookie only, never in what the page's script reads.
  expect(signedIn.body).toEqual({ state: "signed-in" });
  expect(signedIn.cookie).toMatch(new RegExp(`^desk_session_${desk.server.port}=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000$`));
  const cookie = signedIn.cookie!.split(";")[0]!;
  expect((await threadsWith(cookie)).status).toBe(200);
  const request = new Request(`http://${desk.host}/`, { headers: { cookie } });
  expect(guard.listSessions(request)).toMatchObject([{ browser: "Google Chrome", method: "window", current: true }]);
  expect(await stateOf(id)).toEqual({ body: { state: "gone" }, cookie: null });
});

test("each sign-in route refuses a foreign Origin, a body that isn't JSON, a foreign Host and localhost; other routes still need a session", async () => {
  const localhost = `localhost:${desk.server.port}`;
  for (const path of ROUTES) {
    expect((await post(path, {}, { origin: "http://evil.example" })).status).toBe(403);
    expect((await post(path, {}, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(path, {}, { host: `evil.example:${desk.server.port}` })).status).toBe(421);
    expect((await post(path, {}, { host: localhost })).status).toBe(421);
    expect((await post(path, {}, { origin: `http://${localhost}` })).status).toBe(403);
  }
  expect(windows).toEqual([]);
  // And nothing else stopped needing a session.
  expect((await threadsWith("")).status).toBe(401);
  expect((await post("/api/threads", {})).status).toBe(401);
  expect((await fetch(`http://${desk.host}/api/log`, { headers: { host: desk.host } })).status).toBe(401);
});

test("Cancel closes the window, and the page reads that it was cancelled; a body without an id gets 400", async () => {
  const { id } = await started();
  const cancelled = await post("/api/signin/cancel", { id });
  expect(await cancelled.json()).toEqual({ ok: true });
  expect(windows[0]!.closed).toBe(true);
  expect((await stateOf(id)).body).toEqual({ state: "cancelled" });
  // An id desk doesn't know is no error: the page only wants the window gone.
  expect((await post("/api/signin/cancel", { id: "0".repeat(64) })).status).toBe(200);
  for (const path of ["/api/signin/state", "/api/signin/cancel"]) {
    expect((await post(path, {})).status).toBe(400);
    expect((await post(path, { id: 7 })).status).toBe(400);
  }
});

test("sign out everywhere ends a sign-in whose code was typed but not yet collected", async () => {
  const { id, code } = await started();
  await windows[0]!.answer({ code });
  expect(guard.revoke("all")).toBe(0);
  expect(await stateOf(id)).toEqual({ body: { state: "cancelled" }, cookie: null });
  expect(desk.db.query("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });
});

test("signing one browser out leaves a waiting sign-in alone", async () => {
  const other = guard.redeem(guard.setupCode)!;
  const { id, code } = await started();
  guard.signOut(new Request(`http://${desk.host}/`, { headers: { cookie: `desk_session_${desk.server.port}=${other}` } }));
  expect(windows[0]!.closed).toBe(false);
  await windows[0]!.answer({ code });
  expect((await stateOf(id)).body).toEqual({ state: "signed-in" });
});

test("the start's answer says when there's no window, and who was refused", async () => {
  windowProblem = "no-screen";
  const noWindow = await post("/api/signin", {});
  expect([noWindow.status, await noWindow.json()]).toEqual([200, { window: false, machine: "test-mac", reason: "no-screen" }]);
  windowProblem = null;
  peer = { ok: false, reason: "other-user" };
  const refused = await post("/api/signin", {});
  expect([refused.status, await refused.json()]).toEqual([403, { error: "not-owner", reason: "other-user", user: "owner" }]);
  expect(windows).toEqual([]);
});
