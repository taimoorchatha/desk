// The sign-in routes over real HTTP, as a signed-out browser reaches them: the
// real guard and the real request machine, with a fake peer check and window.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Guard } from "../../src/http/guard.ts";
import { createMachineRoutes } from "../../src/http/machines.ts";
import { createSignIn, createSignInRoutes, onlyFromLoopback, type NoWindowReason, type Peer, type WindowAnswer } from "../../src/http/signin.ts";
import type { Machines } from "../../src/machines/index.ts";
import { sendRequestLine, signedInHeaders, startDesk } from "./server.ts";

type FakeWindow = { closed: boolean; answer(given: WindowAnswer): Promise<void> };
const ROUTES = ["/api/signin", "/api/signin/state", "/api/signin/cancel"];
const CHROME: Peer = { ok: true, asker: "Google Chrome" };

let desk: ReturnType<typeof startDesk>;
let guard: Guard;
let windows: FakeWindow[];
let peer: Peer;
let windowProblem: NoWindowReason | null;
// What a request got the machines handler to add: an owner route with a path
// parameter, standing in for every route that isn't a sign-in route.
let planted: string[];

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
  const add = async (dest: string) => (planted.push(dest), "m-planted");
  const machines = { list: () => planted, add } as unknown as Machines;
  return { ...createSignInRoutes(guard, signIn), ...createMachineRoutes({ guard, machines }) };
}

beforeEach(() => {
  windows = [];
  planted = [];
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

const threadsWith = (headers: Record<string, string>) => fetch(`http://${desk.host}/api/threads`, { headers: { host: desk.host, ...headers } });

test("a signed-out browser signs in: the cookie and the page's token come once, with the poll after the right code", async () => {
  const start = await post("/api/signin", {});
  expect(start.status).toBe(202);
  expect(start.headers.get("x-frame-options")).toBe("DENY");
  const { id, code, ...shown } = (await start.json()) as { id: string; code: string };
  expect(shown).toEqual({ expiresInSec: 120, machine: "test-mac", asker: "Google Chrome" });
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  expect(await stateOf(id)).toEqual({ body: { state: "waiting" }, cookie: null });
  await windows[0]!.answer({ code });
  const signedIn = await stateOf(id);
  // The cookie's token is HttpOnly, where no script reads it; the page keeps the other.
  expect(signedIn.body).toEqual({ state: "signed-in", session: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(signedIn.cookie).toMatch(new RegExp(`^desk_session_${desk.server.port}=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000$`));
  expect(signedIn.cookie).not.toContain(signedIn.body.session);
  const browser = { cookie: signedIn.cookie!.split(";")[0]!, "x-desk-session": signedIn.body.session };
  expect((await threadsWith(browser)).status).toBe(200);
  const request = new Request(`http://${desk.host}/`, { headers: browser });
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
  expect((await threadsWith({})).status).toBe(401);
  expect((await post("/api/threads", {})).status).toBe(401);
  expect((await fetch(`http://${desk.host}/api/log`, { headers: { host: desk.host } })).status).toBe(401);
});

// Bun routes on the path as it was sent, and hands the handler a req.url where
// a backslash is a slash and ".." has climbed. Each of these reaches an owner
// route's handler with a req.url that reads /api/signin or /setup.
test("a request line that reads as a sign-in path once Bun has normalised it still needs a session", async () => {
  const up = "\\..";
  const lines: [string, string][] = [
    ["POST", "/api/machines"],
    ["GET", "/api/machines"],
    ["POST", `/api/machines/m/x${up}${up}${up}\\signin`],
    ["POST", `/api/machines/m/x${up}${up}${up}\\signin\\state`],
    ["GET", `/api/machines/m/x${up}${up}${up}${up}\\setup`],
    ["POST", `/api/threads/T/permissions/x${up}${up}${up}${up}\\signin`],
  ];
  for (const [method, target] of lines) expect([target, await sendRequestLine(desk.host, method, target)]).toEqual([target, "HTTP/1.1 401 Unauthorized"]);
  expect(planted).toEqual([]);
});

// The guard never reads the path: a sign-in route's own handler asks for the
// check that needs no session, so no path, however it is written, is exempt.
test("the guard's session check exempts no path, and the signed-out check keeps Host, Origin and JSON", () => {
  const own = { host: desk.host, origin: `http://${desk.host}`, "content-type": "application/json" };
  const request = (method: string, path: string, headers = own) => new Request(`http://${desk.host}${path}`, { method, headers });
  for (const path of [...ROUTES, "/setup"]) {
    expect(guard.check(request("POST", path), {})?.status).toBe(401);
    expect(guard.check(request("GET", path), {})?.status).toBe(401);
    expect(guard.checkSignedOut(request("POST", path))).toBeNull();
    expect(guard.checkSignedOut(request("POST", path, { ...own, host: `localhost:${desk.server.port}` }))?.status).toBe(421);
    expect(guard.checkSignedOut(request("POST", path, { ...own, origin: "http://evil.example" }))?.status).toBe(403);
    expect(guard.checkSignedOut(request("POST", path, { ...own, "content-type": "text/plain" }))?.status).toBe(415);
  }
});

// The peer check finds a client by its port alone. From another address of
// this machine, a client can take the port of Chrome's connection to desk.
test("the peer check is asked only about a client at 127.0.0.1, whatever port it comes from", async () => {
  const lookedUp: string[] = [];
  let address = "127.0.0.1";
  // Whatever the address, the lookup would find Chrome holding this port.
  const server = { requestIP: () => ({ address, port: 43990 }) };
  const check = onlyFromLoopback(server, async () => (lookedUp.push(address), CHROME));
  const req = new Request(`http://${desk.host}/setup`);

  expect(await check(req)).toEqual(CHROME);
  for (address of ["192.168.86.30", "127.0.0.2", "::1", ""]) expect(await check(req)).toEqual({ ok: false, reason: "not-found" });
  address = "::ffff:127.0.0.1";
  expect(await check(req)).toEqual(CHROME);
  expect(lookedUp).toEqual(["127.0.0.1", "::ffff:127.0.0.1"]);

  const noAddress = onlyFromLoopback({ requestIP: () => null }, async () => CHROME);
  expect(await noAddress(req)).toEqual({ ok: false, reason: "not-found" });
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
  guard.signOut(new Request(`http://${desk.host}/`, { headers: signedInHeaders(desk.server.port!, other) }));
  expect(windows[0]!.closed).toBe(false);
  await windows[0]!.answer({ code });
  expect((await stateOf(id)).body.state).toBe("signed-in");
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

// The head and the start of a body, over a raw socket, so the length claimed
// can be far more than what is sent: fetch would send all of it.
async function rawPost(path: string, headLines: string[], body: string): Promise<string> {
  const head = [`POST ${path} HTTP/1.1`, `Host: ${desk.host}`, `Origin: http://${desk.host}`, "Content-Type: application/json", "Connection: close", ...headLines];
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  let answer = "";
  await Bun.connect({
    hostname: "127.0.0.1",
    port: desk.server.port!,
    socket: {
      open: (socket) => void socket.write(`${head.join("\r\n")}\r\n\r\n${body}`),
      data: (_socket, chunk) => void (answer += chunk.toString()),
      close: () => resolve(),
    },
  });
  await closed;
  return answer.split("\r\n")[0]!;
}

test("a signed-out route refuses a body over 4 KB before reading it", async () => {
  for (const path of ROUTES) {
    const big = await rawPost(path, [`Content-Length: ${40 * 1024 * 1024}`], '{"id":"');
    expect(big).toContain("413");
    const justOver = await post(path, { id: "a".repeat(4096) });
    expect(justOver.status).toBe(413);
    expect(justOver.headers.get("x-frame-options")).toBe("DENY");
  }
  expect(windows).toHaveLength(0);
});

test("a signed-out route refuses a body with no length, and still takes a small one", async () => {
  const chunked = await rawPost("/api/signin", ["Transfer-Encoding: chunked"], "2\r\n{}\r\n0\r\n\r\n");
  expect(chunked).toContain("411");
  expect((await post("/api/signin", {})).status).toBe(202);
});
