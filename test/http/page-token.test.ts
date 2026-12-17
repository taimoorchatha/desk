// The session's second token, the one the page keeps (package SH).
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createGuard, guardMigrations, type Guard, type SessionTokens } from "../../src/http/guard.ts";
import { startDesk } from "./server.ts";

const PORT = 4141;
const HOST = `127.0.0.1:${PORT}`;
const COOKIE = `desk_session_${PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const UPGRADE = { origin: `http://${HOST}`, upgrade: "websocket" };

function freshGuard() {
  const db = new Database(":memory:");
  for (const migration of guardMigrations) db.exec(migration.sql);
  const clock = { now: Date.parse("2026-12-01T10:00:00.000Z") };
  return { db, clock, guard: createGuard({ port: PORT, db, now: () => clock.now }) };
}

const cookieOf = (session: SessionTokens) => `${COOKIE}=${session.cookie}`;
const both = (session: SessionTokens) => ({ cookie: cookieOf(session), "x-desk-session": session.page });

async function answer(guard: Guard, headers: Record<string, string>, path = "/api/threads"): Promise<string> {
  const refused = guard.check(new Request(`http://${HOST}${path}`, { headers: { host: HOST, ...headers } }), {});
  return refused ? `${refused.status} ${await refused.text()}` : "ok";
}

test("a request needs both tokens of one session: either alone, or halves of two, is refused", async () => {
  const { guard } = freshGuard();
  const [mine, other] = [guard.redeem(guard.setupCode)!, guard.redeem(guard.newSetupCode())!];
  expect(await answer(guard, both(mine))).toBe("ok");
  expect(await answer(guard, { cookie: cookieOf(mine) })).toBe("401 Unauthorized");
  expect(await answer(guard, { "x-desk-session": mine.page })).toBe("401 Unauthorized");
  expect(await answer(guard, { cookie: cookieOf(mine), "x-desk-session": other.page })).toBe("401 Unauthorized");
  expect(await answer(guard, { cookie: `${COOKIE}=${mine.page}`, "x-desk-session": mine.cookie })).toBe("401 Unauthorized");
});

// A URL ends up in history and logs; the socket is the one place a header can't go.
test("the page's token in the URL's s parameter counts only on a WebSocket upgrade", async () => {
  const { guard } = freshGuard();
  const mine = guard.redeem(guard.setupCode)!;
  const withS = `/api/live?s=${mine.page}`;
  expect(await answer(guard, { ...UPGRADE, cookie: cookieOf(mine) }, withS)).toBe("ok");
  expect(await answer(guard, { cookie: cookieOf(mine) }, withS)).toBe("401 Unauthorized");
  expect(await answer(guard, { ...UPGRADE, cookie: cookieOf(mine) }, "/api/live")).toBe("401 Unauthorized");
});

test("only a request with both halves learns that its session expired", async () => {
  const { guard, clock } = freshGuard();
  const mine = guard.redeem(guard.setupCode)!;
  clock.now += 30 * DAY_MS;
  expect(await answer(guard, both(mine))).toBe("401 Session expired");
  expect(await answer(guard, { cookie: cookieOf(mine) })).toBe("401 Unauthorized");
});

test("an older desk run on data this one migrated can still make more than one session", async () => {
  const { db, guard } = freshGuard();
  // As a desk from before the page's token writes a session: no page_hash.
  const insert = db.query("INSERT INTO sessions (token_hash, created_at, expires_at, browser, method) VALUES (?, ?, ?, NULL, 'link')");
  insert.run(new Bun.CryptoHasher("sha256").update("old").digest("hex"), "2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z");
  expect(() => insert.run("b", "2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z")).not.toThrow();
  // Back on this desk, such a session has no page's token to show, so it signs nothing in.
  expect(await answer(guard, { cookie: `${COOKIE}=old`, "x-desk-session": "" })).toBe("401 Unauthorized");
});

// G193 in signin.md, then the live socket, over real HTTP.
test("a real desk refuses a copied cookie with the right Host and Origin, and opens its socket only with the page's token", async () => {
  const desk = startDesk();
  try {
    // Host, Origin and the cookie: all a server on another port receives.
    const { "x-desk-session": page, ...copied } = desk.headers;
    const threads = (headers: Record<string, string>) => fetch(`http://${desk.host}/api/threads`, { headers });
    expect((await threads(copied)).status).toBe(401);
    expect((await threads(desk.headers)).status).toBe(200);

    const opens = (url: string) =>
      new Promise<boolean>((resolve) => {
        // Bun's WebSocket accepts headers; its types only describe the browser constructor.
        const ws = new WebSocket(url, { headers: copied } as unknown as string[]);
        ws.onopen = () => (ws.close(), resolve(true));
        ws.onerror = () => resolve(false);
      });
    expect(await opens(`ws://${desk.host}/api/live?s=${page}`)).toBe(true);
    expect(await opens(`ws://${desk.host}/api/live`)).toBe(false);
  } finally {
    desk.stop();
  }
});
