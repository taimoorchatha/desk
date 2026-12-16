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
  test("allows 127.0.0.1 and localhost on our port", () => {
    expect(status(request("/api/threads"))).toBeNull();
    expect(status(request("/api/threads", { headers: { host: `localhost:${PORT}` } }))).toBeNull();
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
    expect(status(post("/api/threads", { origin: `http://localhost:${PORT}` }))).toBeNull();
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
    const after = createGuard({ port: PORT, db: old });
    expect(after.check(request("/", { headers: { cookie: cookieOf("kept") } }), server)).toBeNull();
    expect(old.query("SELECT browser, method FROM sessions").all()).toEqual([{ browser: null, method: "link" }]);
  });
});

test("session cookie is HttpOnly, SameSite=Strict, whole-site", () => {
  expect(guard.sessionCookie("abc")).toBe("desk_session_4141=abc; HttpOnly; SameSite=Strict; Path=/");
});
