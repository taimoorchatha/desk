import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { checkPeer, type Peer } from "../../src/http/client-process.ts";
import { createGuard, guardMigrations, type Guard } from "../../src/http/guard.ts";
import { createSetupRoutes, type SetupDeps } from "../../src/http/setup.ts";
import { startDesk } from "./server.ts";

// Nothing listens here: the route is called directly, as Bun would call it.
const HOST = "127.0.0.1:4177";
const COOKIE = "desk_session_4177";
const CHROME: Peer = { ok: true, asker: "Google Chrome" };
// What desk passes when its start-up self-test found the check can't work here.
const NO_CHECK: SetupDeps = { checkPeer: "self-test-not-passed" };
const canLookUp = process.platform === "darwin" || process.platform === "linux";

let db: Database;
let guard: Guard;

beforeEach(() => {
  db = new Database(":memory:");
  for (const migration of guardMigrations) db.exec(migration.sql);
  guard = createGuard({ port: 4177, db });
});

// Opens a link the way a browser does: a GET with the cookies it holds.
function open(deps: SetupDeps, code: string, init: { cookie?: string; signal?: AbortSignal } = {}): Promise<Response> {
  const req = new Request(`http://${HOST}/setup?code=${code}`, { headers: { host: HOST, cookie: init.cookie ?? "" }, signal: init.signal });
  return createSetupRoutes(guard, deps)["/setup"].GET(req, {});
}

function sessions() {
  return db.query<{ browser: string | null; method: string }, []>("SELECT browser, method FROM sessions").all();
}

// What the browser holds after a link's redirect: the cookie, and the page's
// token from the redirect's fragment.
function browserOf(answer: Response): { cookie: string; "x-desk-session": string } {
  const page = answer.headers.get("location")!.split("#s=")[1]!;
  return { cookie: answer.headers.get("set-cookie")!.split(";")[0]!, "x-desk-session": page };
}

function isSignedIn(browser: Record<string, string>): boolean {
  return guard.check(new Request(`http://${HOST}/api/threads`, { headers: { host: HOST, ...browser } }), {}) === null;
}

test("a link opened by a refused program still works for the owner", async () => {
  const answers: Peer[] = [{ ok: false, reason: "other-user" }, CHROME];
  const deps = { checkPeer: async () => answers.shift()! };

  const stranger = await open(deps, guard.setupCode);
  expect(stranger.status).toBe(403);
  expect(await stranger.text()).toContain("the account desk runs as");
  expect(stranger.headers.get("set-cookie")).toBeNull();
  expect(sessions()).toEqual([]);

  const owner = await open(deps, guard.setupCode);
  expect(owner.status).toBe(302);
  expect(isSignedIn(browserOf(owner))).toBe(true);
  expect(sessions()).toEqual([{ browser: "Google Chrome", method: "link" }]);
});

test("each refusal says why, and none uses the link up", async () => {
  const texts = { "other-user": "the account desk runs as", "desk-child": "desk itself started it", "not-found": "couldn't tell which program" };
  for (const reason of ["other-user", "desk-child", "not-found"] as const) {
    const answer = await open({ checkPeer: async () => ({ ok: false, reason }) }, guard.setupCode);
    expect(answer.status).toBe(403);
    expect(await answer.text()).toContain(texts[reason]);
    expect(answer.headers.get("x-frame-options")).toBe("DENY");
  }
  expect(guard.codeWorks(guard.setupCode)).toBe(true);
});

test("a wrong code is refused before the peer check runs", async () => {
  let checks = 0;
  const deps = { checkPeer: async () => (checks++, CHROME) };
  expect((await open(deps, "wrong")).status).toBe(403);
  expect((await open(deps, "")).status).toBe(403);
  expect(checks).toBe(0);
});

test("a request closed during the check signs nothing in, and the link survives", async () => {
  const closing = new AbortController();
  const deps = { checkPeer: async () => (closing.abort(), CHROME) };
  const answer = await open(deps, guard.setupCode, { signal: closing.signal });
  expect(answer.status).toBe(400);
  expect(sessions()).toEqual([]);
  expect(guard.codeWorks(guard.setupCode)).toBe(true);
});

test("where the self-test didn't pass, a link signs in as before, with no browser name", async () => {
  const answer = await open(NO_CHECK, guard.setupCode);
  expect(answer.status).toBe(302);
  expect(answer.headers.get("location")).toMatch(/^\/#s=[0-9a-f]{64}$/);
  expect(sessions()).toEqual([{ browser: null, method: "link" }]);
});

// A check that is left out must never mean "skip it": that is how a running
// desk came to sign in whoever opened a link while the check sat unused.
test("a caller that names no peer check, and no reason to skip it, gets an error and no route", () => {
  // @ts-expect-error the check is a required argument
  expect(() => createSetupRoutes(guard)).toThrow("needs a peer check");
  // @ts-expect-error and has no default inside the argument
  expect(() => createSetupRoutes(guard, {})).toThrow("needs a peer check");
  // @ts-expect-error a skip is the one named reason, not any string
  expect(() => createSetupRoutes(guard, { checkPeer: "skip" })).toThrow("needs a peer check");
  const unset = undefined as unknown as SetupDeps["checkPeer"];
  expect(() => createSetupRoutes(guard, { checkPeer: unset })).toThrow("needs a peer check");
});

test("a signed-in browser that opens a link trades its session for a new one", async () => {
  const deps = { checkPeer: async () => CHROME };
  const first = browserOf(await open(deps, guard.setupCode));
  const second = browserOf(await open(deps, guard.newSetupCode(), { cookie: `other=1; ${first.cookie}` }));

  expect(second.cookie).toStartWith(`${COOKIE}=`);
  expect(second.cookie).not.toBe(first.cookie);
  expect(second["x-desk-session"]).not.toBe(first["x-desk-session"]);
  expect(isSignedIn(first)).toBe(false);
  expect(isSignedIn(second)).toBe(true);
  expect(sessions()).toHaveLength(1);
});

test("a link whose code is wrong leaves the browser's session alone", async () => {
  const first = browserOf(await open(NO_CHECK, guard.setupCode));
  expect((await open(NO_CHECK, "wrong", { cookie: first.cookie })).status).toBe(403);
  expect(isSignedIn(first)).toBe(true);
});

test("two requests with one code: only the first signs in", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const deps = { checkPeer: () => held.then(() => CHROME) };
  const both = [open(deps, guard.setupCode), open(deps, guard.setupCode)];
  release();
  const statuses = (await Promise.all(both)).map((answer) => answer.status);
  expect(statuses).toEqual([302, 403]);
  expect(sessions()).toHaveLength(1);
});

// The real check, over a real connection. This test process plays desk, so
// its own fetch is the one program the check must always refuse.
test.skipIf(!canLookUp)("the real peer check refuses desk's own process, and the link survives", async () => {
  const desk = startDesk({ signedIn: false, extraRoutes: (guard) => createSetupRoutes(guard, { checkPeer: (req) => checkPeer(req, desk.server) }) });
  try {
    const code = desk.deps.guard.setupCode;
    const answer = await fetch(`http://${desk.host}/setup?code=${code}`, { headers: { host: desk.host }, redirect: "manual" });
    expect(answer.status).toBe(403);
    expect(await answer.text()).toContain("desk itself started it");
    expect(desk.deps.guard.redeem(code)).not.toBeNull();
  } finally {
    desk.stop();
  }
});
