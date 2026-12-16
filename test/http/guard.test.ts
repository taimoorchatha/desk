import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGuard, guardMigrations, type Guard } from "../../src/http/guard.ts";

const PORT = 4141;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://${HOST}`;
const COOKIE = `desk_session_${PORT}`;
const server = {};

let db: Database;
let guard: Guard;
let token: string;

beforeEach(() => {
  db = new Database(":memory:");
  for (const migration of guardMigrations) db.exec(migration.sql);
  guard = createGuard({ port: PORT, db });
  token = guard.redeem(guard.setupCode)!;
});

function request(path: string, init: { method?: string; headers?: Record<string, string> } = {}): Request {
  const headers = { host: HOST, cookie: `${COOKIE}=${token}`, ...init.headers };
  return new Request(`http://${HOST}${path}`, { method: init.method ?? "GET", headers });
}

function post(path: string, headers: Record<string, string> = {}): Request {
  return request(path, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
  });
}

function status(req: Request): number | null {
  return guard.check(req, server)?.status ?? null;
}

describe("Host", () => {
  test("allows 127.0.0.1 on our port", () => {
    expect(status(request("/api/threads"))).toBeNull();
  });

  // Another user can serve localhost on [::1], so desk never answers to that
  // name: not with a session, and not on the routes that make one.
  test("rejects localhost with 421, on every route and with a session", () => {
    const localhost = { host: `localhost:${PORT}` };
    expect(status(request("/api/threads", { headers: localhost }))).toBe(421);
    expect(status(request("/setup?code=x", { headers: localhost }))).toBe(421);
    expect(status(post("/api/signin", localhost))).toBe(421);
    expect(status(request("/api/threads", { headers: { host: `LOCALHOST:${PORT}` } }))).toBe(421);
  });

  test("rejects a DNS-rebinding host, a wrong port and a missing host with 421", () => {
    expect(status(request("/api/threads", { headers: { host: `evil.example:${PORT}` } }))).toBe(421);
    expect(status(request("/api/threads", { headers: { host: "127.0.0.1:9999" } }))).toBe(421);
    expect(status(request("/api/threads", { headers: { host: "127.0.0.1" } }))).toBe(421);
    expect(status(request("/api/threads", { headers: { host: "" } }))).toBe(421);
  });

  test("rejects a rebinding host even on /setup", () => {
    expect(status(request("/setup?code=x", { headers: { host: `evil.example:${PORT}` } }))).toBe(421);
  });
});

describe("Origin", () => {
  test("allows a same-origin JSON POST", () => {
    expect(status(post("/api/threads"))).toBeNull();
  });

  test("rejects a page at localhost with 403, whatever cookie it sends", () => {
    expect(status(post("/api/threads", { origin: `http://localhost:${PORT}` }))).toBe(403);
    const upgrade = { upgrade: "websocket", connection: "Upgrade", origin: `http://localhost:${PORT}` };
    expect(status(request("/api/live", { headers: upgrade }))).toBe(403);
  });

  test("rejects cross-site, missing, null and https origins with 403", () => {
    expect(status(post("/api/threads", { origin: "http://evil.example" }))).toBe(403);
    expect(status(post("/api/threads", { origin: "null" }))).toBe(403);
    expect(status(post("/api/threads", { origin: `https://${HOST}` }))).toBe(403);
    const noOrigin = request("/api/threads", { method: "POST", headers: { "content-type": "application/json" } });
    expect(status(noOrigin)).toBe(403);
  });

  test("rejects other unsafe methods without our origin", () => {
    expect(status(request("/api/threads/1", { method: "DELETE" }))).toBe(403);
  });

  test("rejects a WebSocket upgrade from another or no origin", () => {
    const upgrade = { upgrade: "websocket", connection: "Upgrade" };
    expect(status(request("/api/live", { headers: { ...upgrade, origin: "http://evil.example" } }))).toBe(403);
    expect(status(request("/api/live", { headers: upgrade }))).toBe(403);
    expect(status(request("/api/live", { headers: { ...upgrade, origin: ORIGIN } }))).toBeNull();
  });
});

describe("content type", () => {
  test("rejects form and text bodies with 415", () => {
    expect(status(post("/api/threads", { "content-type": "application/x-www-form-urlencoded" }))).toBe(415);
    expect(status(post("/api/threads", { "content-type": "multipart/form-data; boundary=x" }))).toBe(415);
    expect(status(post("/api/threads", { "content-type": "text/plain" }))).toBe(415);
    const noType = request("/api/threads", { method: "POST", headers: { origin: ORIGIN } });
    expect(status(noType)).toBe(415);
  });

  test("accepts JSON with a charset", () => {
    expect(status(post("/api/threads", { "content-type": "Application/JSON; charset=utf-8" }))).toBeNull();
  });
});

describe("session", () => {
  test("a missing, wrong or empty cookie gets 401", () => {
    expect(status(request("/api/threads", { headers: { cookie: "" } }))).toBe(401);
    expect(status(request("/", { headers: { cookie: `${COOKIE}=` + "0".repeat(64) } }))).toBe(401);
    expect(status(request("/", { headers: { cookie: `${COOKIE}=` } }))).toBe(401);
    expect(status(post("/api/threads", { cookie: "other=1" }))).toBe(401);
  });

  test("finds the session among other cookies", () => {
    expect(status(request("/", { headers: { cookie: `a=1; ${COOKIE}=${token}; b=2` } }))).toBeNull();
  });

  test("GET /setup needs no cookie, but nothing else under it is exempt", () => {
    expect(status(request("/setup?code=x", { headers: { cookie: "" } }))).toBeNull();
    expect(status(request("/setup/x", { headers: { cookie: "" } }))).toBe(401);
    const postSetup = post("/setup", { cookie: "" });
    expect(status(postSetup)).toBe(401);
  });

  const SIGN_IN_ROUTES = ["/api/signin", "/api/signin/state", "/api/signin/cancel"];

  test("the three sign-in POSTs need no cookie", () => {
    for (const path of SIGN_IN_ROUTES) expect(status(post(path, { cookie: "" }))).toBeNull();
  });

  test("a sign-in route still refuses a foreign Host, a foreign or missing Origin, and a body that isn't JSON", () => {
    for (const path of SIGN_IN_ROUTES) {
      expect(status(post(path, { cookie: "", host: `evil.example:${PORT}` }))).toBe(421);
      expect(status(post(path, { cookie: "", origin: "http://evil.example" }))).toBe(403);
      expect(status(request(path, { method: "POST", headers: { cookie: "", "content-type": "application/json" } }))).toBe(403);
      expect(status(post(path, { cookie: "", "content-type": "text/plain" }))).toBe(415);
    }
  });

  test("only that method and that exact path are exempt", () => {
    for (const path of SIGN_IN_ROUTES) {
      expect(status(request(path, { headers: { cookie: "" } }))).toBe(401);
      expect(status(post(`${path}/`, { cookie: "" }))).toBe(401);
      expect(status(post(`${path}/x`, { cookie: "" }))).toBe(401);
    }
    expect(status(request("/api/signin", { method: "PUT", headers: { cookie: "", origin: ORIGIN, "content-type": "application/json" } }))).toBe(401);
    expect(status(post("/api/signing", { cookie: "" }))).toBe(401);
    expect(status(post("/api/sessions/revoke", { cookie: "" }))).toBe(401);
    expect(status(post("/api/sign-out", { cookie: "" }))).toBe(401);
  });

  // A browser sends every 127.0.0.1 cookie to every port, so both desks see both tokens.
  test("two desks on different ports each accept only their own cookie", () => {
    const releaseDb = new Database(":memory:");
    for (const migration of guardMigrations) releaseDb.exec(migration.sql);
    const release = createGuard({ port: 4242, db: releaseDb });
    const releaseToken = release.redeem(release.setupCode)!;
    const releaseCookie = release.sessionCookie(releaseToken).split(";")[0]!;
    const shared = `${COOKIE}=${token}; ${releaseCookie}`;
    const releaseRequest = (cookie: string) =>
      new Request("http://127.0.0.1:4242/", { headers: { host: "127.0.0.1:4242", cookie } });

    expect(status(request("/", { headers: { cookie: shared } }))).toBeNull();
    expect(release.check(releaseRequest(shared), server)).toBeNull();
    expect(status(request("/", { headers: { cookie: releaseCookie } }))).toBe(401);
    expect(release.check(releaseRequest(`${COOKIE}=${token}`), server)?.status).toBe(401);
  });

  test("ignores the old portless cookie name", () => {
    expect(status(request("/", { headers: { cookie: `desk_session=${token}` } }))).toBe(401);
  });

  test("stores only a hash of the token", () => {
    const rows = db.query<{ token_hash: string }, []>("SELECT token_hash FROM sessions").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toContain(token);
    expect(rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("setup code", () => {
  test("is long and random", () => {
    const other = createGuard({ port: PORT, db });
    expect(guard.setupCode.length).toBeGreaterThanOrEqual(32);
    expect(other.setupCode).not.toBe(guard.setupCode);
  });

  test("works exactly once", () => {
    const fresh = createGuard({ port: PORT, db });
    expect(fresh.redeem("wrong")).toBeNull();
    const first = fresh.redeem(fresh.setupCode);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(fresh.redeem(fresh.setupCode)).toBeNull();
  });

  test("a code from another guard does not work", () => {
    const fresh = createGuard({ port: PORT, db });
    expect(fresh.redeem(guard.setupCode)).toBeNull();
  });

  test("its file is deleted once it is redeemed, and not before", () => {
    const setupCodeFile = join(mkdtempSync(join(tmpdir(), "desk-guard-")), "setup-code");
    const fresh = createGuard({ port: PORT, db, setupCodeFile });
    writeFileSync(setupCodeFile, fresh.setupCode);
    expect(fresh.redeem("wrong")).toBeNull();
    expect(existsSync(setupCodeFile)).toBe(true);
    expect(fresh.redeem(fresh.setupCode)).not.toBeNull();
    expect(existsSync(setupCodeFile)).toBe(false);
  });

  test("works until 10 minutes after start-up", () => {
    let now = 1_000_000;
    const fresh = createGuard({ port: PORT, db, now: () => now });
    now += 10 * 60 * 1000;
    expect(fresh.redeem(fresh.setupCode)).not.toBeNull();
  });

  test("expires after 10 minutes", () => {
    let now = 1_000_000;
    const fresh = createGuard({ port: PORT, db, now: () => now });
    now += 10 * 60 * 1000 + 1;
    expect(fresh.redeem(fresh.setupCode)).toBeNull();
  });

  test("a new code replaces the old one, works once, and has its own 10 minutes", () => {
    let now = 1_000_000;
    const fresh = createGuard({ port: PORT, db, now: () => now });
    const first = fresh.setupCode;
    now += 10 * 60 * 1000 + 1;
    const second = fresh.newSetupCode();
    expect(fresh.setupCode).toBe(second);
    expect(second).not.toBe(first);
    expect(fresh.redeem(first)).toBeNull();
    now += 10 * 60 * 1000;
    expect(fresh.redeem(second)).not.toBeNull();
    expect(fresh.redeem(second)).toBeNull();
    expect(fresh.redeem(fresh.newSetupCode())).not.toBeNull();
  });
});

describe("a link's session", () => {
  const sessions = () => db.query<{ browser: string | null; method: string }, []>("SELECT browser, method FROM sessions").all();
  const cookieOf = (session: string) => `${COOKIE}=${session}`;
  const passes = (session: string) => status(request("/", { headers: { cookie: cookieOf(session) } })) === null;

  test("records the browser that opened the link, and that a link made it", () => {
    guard.redeem(guard.newSetupCode(), { browser: "Safari (WebKit)" });
    expect(sessions()).toEqual([
      { browser: null, method: "link" },
      { browser: "Safari (WebKit)", method: "link" },
    ]);
  });

  test("replaces the session the browser already has", () => {
    const fresh = guard.redeem(guard.newSetupCode(), { cookie: `a=1; ${cookieOf(token)}` })!;
    expect(passes(token)).toBe(false);
    expect(passes(fresh)).toBe(true);
    expect(sessions()).toHaveLength(1);
  });

  test("leaves another browser's session alone", () => {
    const other = guard.redeem(guard.newSetupCode(), { cookie: "" })!;
    expect(passes(token)).toBe(true);
    expect(passes(other)).toBe(true);
  });

  test("a wrong, used or expired code signs nobody out", () => {
    let now = 1_000_000;
    const timed = createGuard({ port: PORT, db, now: () => now });
    const used = guard.setupCode;
    now += 10 * 60 * 1000 + 1;
    expect(guard.redeem("wrong", { cookie: cookieOf(token) })).toBeNull();
    expect(guard.redeem(used, { cookie: cookieOf(token) })).toBeNull();
    expect(timed.redeem(timed.setupCode, { cookie: cookieOf(token) })).toBeNull();
    expect(passes(token)).toBe(true);
  });

  // The guard reads every cookie of its name, so the replacement does too:
  // a planted dead cookie in front must not leave the old session behind.
  test("replaces the session even when a dead cookie of desk's name comes first", () => {
    const planted = cookieOf("0".repeat(64));
    const fresh = guard.redeem(guard.newSetupCode(), { cookie: `${planted}; ${cookieOf(token)}` })!;
    expect(passes(token)).toBe(false);
    expect(passes(fresh)).toBe(true);
    expect(sessions()).toHaveLength(1);
  });

  test("the replaced session's listeners hear it ended, and a bad code tells nobody", () => {
    const ended: [string[], boolean][] = [];
    guard.onSessionsEnded((hashes, everywhere) => ended.push([hashes, everywhere]));
    const hash = guard.sessionOf(request("/", { headers: { cookie: cookieOf(token) } }))!.hash;
    guard.redeem("wrong", { cookie: cookieOf(token) });
    expect(ended).toEqual([]);
    guard.redeem(guard.newSetupCode(), { cookie: cookieOf(token) });
    expect(ended).toEqual([[[hash], false]]);
  });

  test("a session listed with no browser reads as an empty name, and a named one keeps it", () => {
    const named = guard.redeem(guard.newSetupCode(), { browser: "Safari (WebKit)" })!;
    const listed = guard.listSessions(request("/", { headers: { cookie: cookieOf(named) } }));
    expect(listed.map((session) => [session.browser, session.method, session.current])).toEqual([
      ["", "link", false],
      ["Safari (WebKit)", "link", true],
    ]);
  });

  test("a session made with the desk window says so, names its browser and lasts 30 days", () => {
    let now = Date.parse("2026-12-16T00:00:00.000Z");
    const timed = createGuard({ port: PORT, db, now: () => now });
    const made = timed.newWindowSession("Google Chrome");
    expect(made).toMatch(/^[0-9a-f]{64}$/);
    const mine = request("/", { headers: { cookie: cookieOf(made) } });
    expect(timed.check(mine, server)).toBeNull();
    const listed = timed.listSessions(mine).find((session) => session.current);
    expect(listed).toMatchObject({ browser: "Google Chrome", method: "window", expiresAt: "2027-01-15T00:00:00.000Z" });
    now += 30 * 24 * 60 * 60 * 1000;
    expect(timed.check(mine, server)?.status).toBe(401);
  });

  test("migration ids never change: the expiry comes after the browser columns", () => {
    expect(guardMigrations.map((migration) => migration.id)).toEqual(["guard-001-sessions", "guard-002-session-browser", "guard-003-session-expiry"]);
    expect(guardMigrations[1]!.sql).toBe("ALTER TABLE sessions ADD COLUMN browser TEXT; ALTER TABLE sessions ADD COLUMN method TEXT NOT NULL DEFAULT 'link'");
  });

  // The owner's database may have run guard-002 already and signed browsers in since.
  test("a database that already has browser and method gains only the expiry", () => {
    const old = new Database(":memory:");
    for (const migration of guardMigrations.slice(0, 2)) old.exec(migration.sql);
    const insert = old.query("INSERT INTO sessions (token_hash, created_at, browser, method) VALUES (?, ?, ?, 'link')");
    insert.run("named", "2026-12-10T09:00:00.000Z", "Safari (WebKit)");
    insert.run("unnamed", "2026-12-11T09:00:00.000Z", null);
    old.exec(guardMigrations[2]!.sql);

    const columns = old.query<{ name: string }, []>("PRAGMA table_info(sessions)").all().map((column) => column.name);
    expect(columns).toEqual(["token_hash", "created_at", "browser", "method", "expires_at"]);
    expect(old.query("SELECT token_hash, browser, method, expires_at FROM sessions ORDER BY created_at").all()).toEqual([
      { token_hash: "named", browser: "Safari (WebKit)", method: "link", expires_at: "2027-01-09T09:00:00.000Z" },
      { token_hash: "unnamed", browser: null, method: "link", expires_at: "2027-01-10T09:00:00.000Z" },
    ]);
    const after = createGuard({ port: PORT, db: old, now: () => Date.parse("2026-12-12T00:00:00.000Z") });
    expect(after.hasSession("named")).toBe(true);
    expect(after.redeem(after.setupCode, { browser: "Firefox" })).not.toBeNull();
    expect(old.query("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 3 });
  });

  test("codeWorks says whether a code would be redeemed, and uses nothing up", () => {
    let now = 1_000_000;
    const fresh = createGuard({ port: PORT, db, now: () => now });
    const code = fresh.setupCode;
    expect(fresh.codeWorks("wrong")).toBe(false);
    expect(fresh.codeWorks(code)).toBe(true);
    expect(fresh.codeWorks(code)).toBe(true);
    expect(fresh.redeem(code)).not.toBeNull();
    expect(fresh.codeWorks(code)).toBe(false);
    const late = fresh.newSetupCode();
    now += 10 * 60 * 1000 + 1;
    expect(fresh.codeWorks(late)).toBe(false);
  });

  test("a session made before desk recorded browsers still works, as a link's", () => {
    const old = new Database(":memory:");
    old.exec(guardMigrations[0]!.sql);
    old.query("INSERT INTO sessions (token_hash, created_at) VALUES (?, ?)").run(new Bun.CryptoHasher("sha256").update("kept").digest("hex"), "2026-12-01T00:00:00.000Z");
    for (const migration of guardMigrations.slice(1)) old.exec(migration.sql);
    const after = createGuard({ port: PORT, db: old, now: () => Date.parse("2026-12-02T00:00:00.000Z") });
    expect(after.check(request("/", { headers: { cookie: cookieOf("kept") } }), server)).toBeNull();
    expect(old.query("SELECT browser, method FROM sessions").all()).toEqual([{ browser: null, method: "link" }]);
  });
});

test("session cookie is HttpOnly, SameSite=Strict, whole-site, and kept for 30 days", () => {
  expect(guard.sessionCookie("abc")).toBe("desk_session_4141=abc; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000");
  expect(guard.clearedCookie()).toBe("desk_session_4141=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
});

describe("sessions that end", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  let now: number;
  let timed: Guard;
  // A second later each time, so the list's order is the order of sign-in.
  const signIn = () => {
    now += 1000;
    return timed.redeem(timed.newSetupCode())!;
  };
  const withCookie = (cookie: string) => request("/api/threads", { headers: { cookie } });
  const answer = async (cookie: string) => {
    const refused = timed.check(withCookie(cookie), server);
    return refused ? `${refused.status} ${await refused.text()}` : "ok";
  };

  beforeEach(() => {
    now = Date.parse("2026-12-01T10:00:00.000Z");
    db.run("DELETE FROM sessions");
    timed = createGuard({ port: PORT, db, now: () => now });
  });

  test("a session works for 30 days, then gets 401 with the reason", async () => {
    const mine = `${COOKIE}=${signIn()}`;
    now += 30 * DAY_MS - 1;
    expect(await answer(mine)).toBe("ok");
    now += 1;
    expect(await answer(mine)).toBe("401 Session expired");
    expect(timed.sessionOf(withCookie(mine))).toBeNull();
  });

  test("the 30 days are counted from one reading of the clock", () => {
    const ticking = createGuard({ port: PORT, db, now: () => now++ });
    const [listed] = ticking.listSessions(withCookie(`${COOKIE}=${ticking.redeem(ticking.setupCode)}`));
    expect(Date.parse(listed!.expiresAt) - Date.parse(listed!.createdAt)).toBe(30 * DAY_MS);
  });

  test("ended sessions are deleted at the next sign-in and at start-up", () => {
    const count = () => db.query<{ n: number }, []>("SELECT count(*) AS n FROM sessions").get()!.n;
    signIn();
    signIn();
    now += 30 * DAY_MS;
    expect(count()).toBe(2);
    signIn();
    expect(count()).toBe(1);
    now += 30 * DAY_MS;
    createGuard({ port: PORT, db, now: () => now });
    expect(count()).toBe(0);
  });

  test("the migration gives old sessions 30 days from when they were made", () => {
    const old = new Database(":memory:");
    old.exec(guardMigrations[0]!.sql);
    const insert = old.query("INSERT INTO sessions (token_hash, created_at) VALUES (?, ?)");
    insert.run("stale", "2026-10-31T10:00:00.000Z");
    insert.run("fresh", "2026-11-20T08:30:00.250Z");
    for (const migration of guardMigrations.slice(1)) old.exec(migration.sql);

    const rows = old.query("SELECT token_hash, expires_at, browser, method FROM sessions ORDER BY created_at").all();
    expect(rows).toEqual([
      { token_hash: "stale", expires_at: "2026-11-30T10:00:00.000Z", browser: null, method: "link" },
      { token_hash: "fresh", expires_at: "2026-12-20T08:30:00.250Z", browser: null, method: "link" },
    ]);
    const migrated = createGuard({ port: PORT, db: old, now: () => now });
    expect(migrated.hasSession("stale")).toBe(false);
    expect(migrated.hasSession("fresh")).toBe(true);
  });

  // A page on another 127.0.0.1 port can plant a same-named cookie with a
  // narrower Path, which the browser sends before the real one.
  test("a dead cookie of desk's name before the live one doesn't lock the owner out", async () => {
    const live = `${COOKIE}=${signIn()}`;
    const planted = `${COOKIE}=${"0".repeat(64)}`;
    expect(await answer(`${planted}; ${live}`)).toBe("ok");
    expect(await answer(`${planted}; ${planted}; ${planted}; ${live}`)).toBe("ok");
    expect(await answer(`${planted}; ${planted}; ${planted}; ${planted}; ${live}`)).toBe("401 Unauthorized");

    const ended = `${COOKIE}=${signIn()}`;
    now += DAY_MS;
    const later = `${COOKIE}=${signIn()}`;
    now += 29 * DAY_MS;
    expect(await answer(`${ended}; ${later}`)).toBe("ok");
    expect(timed.listSessions(withCookie(`${ended}; ${later}`)).map((session) => session.current)).toEqual([true]);
  });

  test("sign-out ends this browser's session and tells the listeners which", async () => {
    const [mine, other] = [`${COOKIE}=${signIn()}`, `${COOKIE}=${signIn()}`];
    const ended: [string[], boolean][] = [];
    timed.onSessionsEnded((hashes, everywhere) => ended.push([hashes, everywhere]));
    const hash = timed.sessionOf(withCookie(mine))!.hash;

    timed.signOut(withCookie(mine));
    expect(ended).toEqual([[[hash], false]]);
    expect(timed.hasSession(hash)).toBe(false);
    expect(await answer(mine)).toBe("401 Unauthorized");
    expect(await answer(other)).toBe("ok");
    timed.signOut(withCookie(mine));
    expect(ended).toHaveLength(1);
  });

  test("sessions are listed with a public id, and one can be revoked by it", async () => {
    const [mine, other] = [`${COOKIE}=${signIn()}`, `${COOKIE}=${signIn()}`];
    const listed = timed.listSessions(withCookie(mine));
    expect(listed).toHaveLength(2);
    expect(listed[0]).toEqual({
      id: timed.sessionOf(withCookie(mine))!.hash.slice(0, 16),
      browser: "",
      method: "link",
      createdAt: "2026-12-01T10:00:01.000Z",
      expiresAt: "2026-12-31T10:00:01.000Z",
      current: true,
    });
    expect(listed[1]!.current).toBe(false);

    expect(timed.revoke("0".repeat(16))).toBe(0);
    expect(timed.revoke(listed[1]!.id)).toBe(1);
    expect(await answer(other)).toBe("401 Unauthorized");
    expect(await answer(mine)).toBe("ok");
  });

  test("revoking all ends every session and the unused link", async () => {
    const setupCodeFile = join(mkdtempSync(join(tmpdir(), "desk-guard-")), "setup-code");
    const fresh = createGuard({ port: PORT, db, setupCodeFile, now: () => now });
    const [mine, other] = [`${COOKIE}=${signIn()}`, `${COOKIE}=${signIn()}`];
    writeFileSync(setupCodeFile, fresh.setupCode);
    let told: unknown;
    fresh.onSessionsEnded((hashes, everywhere) => (told = [hashes.length, everywhere]));

    expect(fresh.revoke("all")).toBe(2);
    expect(told).toEqual([2, true]);
    expect(await answer(mine)).toBe("401 Unauthorized");
    expect(await answer(other)).toBe("401 Unauthorized");
    expect(existsSync(setupCodeFile)).toBe(false);
    expect(fresh.redeem(fresh.setupCode)).toBeNull();
    expect(fresh.redeem(fresh.newSetupCode())).not.toBeNull();
  });
});
