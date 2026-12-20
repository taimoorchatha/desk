// The security boundary in front of every HTTP and WebSocket request. desk can
// run shell commands, so anything this lets through is code execution on the
// owner's machine. Checks run cheapest-first: Host, Origin, body type, session.
import type { Database } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";

// Same shape as store/db.ts's Migration (package A), kept local until it lands.
export type Migration = { id: string; sql: string };

export const guardMigrations: Migration[] = [
  {
    id: "guard-001-sessions",
    sql: "CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL)",
  },
  {
    // So the owner can tell their sessions apart. Every session before this
    // was made with a link, and desk never learned which browser opened it.
    id: "guard-002-session-browser",
    sql: "ALTER TABLE sessions ADD COLUMN browser TEXT; ALTER TABLE sessions ADD COLUMN method TEXT NOT NULL DEFAULT 'link'",
  },
  // Sessions made before they could end get 30 days from when they were made,
  // so the oldest end with this migration. A row written without an expiry
  // reads as ended, never as endless. browser and method came with guard-002,
  // so this adds only the expiry.
  {
    id: "guard-003-session-expiry",
    sql: `ALTER TABLE sessions ADD COLUMN expires_at TEXT NOT NULL DEFAULT '';
UPDATE sessions SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+30 days')`,
  },
  // The page's token, the second half of every session (package SH). Sessions
  // made before it have none, so no request could pass with them; they end
  // here, rather than being listed as browsers that can't get in, and each
  // browser signs in once more. The index isn't UNIQUE: an older desk run on
  // this data writes '' for every session it makes.
  {
    id: "guard-004-session-page-token",
    sql: `DELETE FROM sessions;
ALTER TABLE sessions ADD COLUMN page_hash TEXT NOT NULL DEFAULT '';
CREATE INDEX sessions_page_hash ON sessions (page_hash)`,
  },
];

// What /setup knows about whoever opened a link: the program's name, which
// the peer check read from the kernel, and the request's Cookie header.
export type LinkOpener = { browser?: string; cookie?: string | null };

// A session's two tokens. A browser sends the cookie to every port on
// 127.0.0.1, so it can't be enough alone. The page keeps the other in its own
// origin's storage and sends it as X-Desk-Session (src/web/session.ts).
export type SessionTokens = { cookie: string; page: string };
export type SessionMethod = "window" | "link";
// What Settings lists. The id is the first 16 hex characters of the token's
// hash: enough to name a session, useless for signing in.
export type SessionInfo = { id: string; browser: string; method: SessionMethod; createdAt: string; expiresAt: string; current: boolean };
// What a live socket keeps of its session, so it can be closed when that ends.
export type LiveSession = { hash: string; expiresAt: number };
// Told which sessions ended, by token hash, and whether it was "everywhere".
export type SessionsEnded = (hashes: string[], everywhere: boolean) => void;
// browser is null when desk never learned which program signed in.
type SessionRow = { token_hash: string; created_at: string; expires_at: string; browser: string | null; method: SessionMethod };

export type Guard = {
  readonly setupCode: string; // the newest code
  newSetupCode(): string;
  check(req: Request, server: { upgrade?: unknown }): Response | null;
  checkSignedOut(req: Request): Response | null; // only for the routes that make a session
  codeWorks(code: string): boolean; // would redeem accept it now? Uses nothing up.
  redeem(code: string, opener?: LinkOpener): SessionTokens | null;
  sessionCookie(token: string): string;
  clearedCookie(): string;
  sessionOf(req: Request): LiveSession | null;
  hasSession(hash: string): boolean;
  listSessions(req: Request): SessionInfo[];
  signOut(req: Request): void;
  revoke(id: string | "all"): number;
  onSessionsEnded(listener: SessionsEnded): void;
  newWindowSession(browser: string): SessionTokens; // for signin.ts, once the owner typed the code
};

const SETUP_CODE_LIFETIME_MS = 10 * 60 * 1000;
// Fixed from sign-in, not from last use: one date to reason about, and no
// write on the request path.
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

function randomHex(bytes: number): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

// Every value sent under one name. A page on another 127.0.0.1 port can plant
// a same-named cookie with a narrower Path, and the browser sends that first.
function readCookies(header: string | null, name: string): string[] {
  const values: string[] = [];
  for (const pair of (header ?? "").split(";")) {
    const [key, ...rest] = pair.trim().split("=");
    if (key === name) values.push(rest.join("="));
  }
  return values;
}

function isJson(contentType: string | null): boolean {
  const mediaType = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return mediaType === "application/json";
}

function isWebSocketUpgrade(req: Request): boolean {
  return req.headers.get("upgrade")?.toLowerCase() === "websocket";
}

// The page's token comes as X-Desk-Session. A browser can't put a header on
// a WebSocket, so a request with Upgrade: websocket may bring it in the URL's
// s parameter instead, on any route, since the guard picks nothing by path. No
// other request may, as a URL ends up in history and logs. That is no wider
// in practice: a page can't set Upgrade on a fetch or a load, an upgrade from
// another origin is refused, and whoever holds the token could send the header.
function pageToken(req: Request): string {
  const header = req.headers.get("x-desk-session");
  if (header) return header;
  if (!isWebSocketUpgrade(req)) return "";
  return new URL(req.url).searchParams.get("s") ?? "";
}

// A setup code left lying around is a standing key, so it works once, only for
// ten minutes after it was made, and `setupCodeFile` (where main.ts saves it) is
// deleted when it is used.
// `server` is part of the agreed signature but unused: an upgrade is recognised
// from the request's own headers, before Bun's server.upgrade() is ever called.
export function createGuard(opts: {
  port: number;
  db: Database;
  setupCodeFile?: string;
  now?: () => number;
}): Guard {
  const now = opts.now ?? Date.now;
  // Never localhost. desk listens on 127.0.0.1 alone, so another user can
  // listen on [::1]:<port>, which browsers try first for that name. Their
  // server would then be the origin a localhost cookie belongs to.
  const ownHost = `127.0.0.1:${opts.port}`;
  const ownOrigin = `http://${ownHost}`;
  // Cookies ignore ports, so two desks on one host (a dev desk beside the real
  // one, or a tunnelled box) would overwrite each other's session with one name.
  const cookieName = `desk_session_${opts.port}`;
  let setupCode = randomHex(32);
  let setupCodeExpiresAt = now() + SETUP_CODE_LIFETIME_MS;
  let setupCodeUsed = false;

  // For `desk link`. The new code replaces the old one, so at most one
  // unused link exists at a time, and it has its own ten minutes.
  function newSetupCode(): string {
    setupCode = randomHex(32);
    setupCodeExpiresAt = now() + SETUP_CODE_LIFETIME_MS;
    setupCodeUsed = false;
    return setupCode;
  }

  const findSession = opts.db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE token_hash = ?");
  const findByPage = opts.db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE page_hash = ?");
  const liveSessions = opts.db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE expires_at > ? ORDER BY created_at");
  const insertSession = opts.db.query("INSERT INTO sessions (token_hash, page_hash, created_at, expires_at, browser, method) VALUES (?, ?, ?, ?, ?, ?)");
  const deleteSession = opts.db.query("DELETE FROM sessions WHERE token_hash = ?");
  const deleteExpired = opts.db.query("DELETE FROM sessions WHERE expires_at <= ?");
  const sessionsEnded: SessionsEnded[] = [];
  const isoNow = () => new Date(now()).toISOString();
  // At start-up and at each sign-in, so ended sessions never pile up.
  deleteExpired.run(isoNow());

  // The session whose two tokens this request carries, or why there is none.
  // The page's token names the row, in one lookup, so every cookie of desk's
  // name can be compared with it: a page on another port can plant any number
  // of them, and none pushes the real one out. "expired" goes only to a
  // request with both halves. Looking up by hash leaks timing only about the
  // hash, which reveals nothing usable about the token.
  function lookUp(req: Request): SessionRow | "expired" | "none" {
    const page = pageToken(req);
    if (page === "") return "none";
    const row = findByPage.get(sha256(page));
    if (!row) return "none";
    const cookieHashes = readCookies(req.headers.get("cookie"), cookieName).map(sha256);
    if (!cookieHashes.includes(row.token_hash)) return "none";
    if (row.expires_at <= isoNow()) return "expired";
    return row;
  }

  // Host, Origin and JSON, with no session: for /setup and the three sign-in
  // routes, which are how a session is made. Their handlers call this, and
  // every other handler calls check. The guard never picks by the path: Bun
  // routes on the path as it was sent, but req.url holds it normalised (a
  // backslash is a slash, ".." has climbed), so a request can reach an owner
  // route's handler with a req.url that reads /api/signin.
  function checkSignedOut(req: Request): Response | null {
    // A rebound DNS name reaches 127.0.0.1 but carries the attacker's Host.
    const host = req.headers.get("host") ?? "";
    if (host !== ownHost) return new Response("Misdirected request", { status: 421 });

    // WebSockets skip CORS entirely, so an upgrade must prove its origin like a POST.
    const isUpgrade = isWebSocketUpgrade(req);
    const isSafeMethod = req.method === "GET" || req.method === "HEAD";
    const origin = req.headers.get("origin") ?? "";
    const needsOrigin = isUpgrade || !isSafeMethod;
    if (needsOrigin && origin !== ownOrigin) return new Response("Forbidden origin", { status: 403 });

    // HTML forms can only send form or text bodies, never application/json.
    if (!isSafeMethod && !isJson(req.headers.get("content-type"))) {
      return new Response("Body must be application/json", { status: 415 });
    }
    return null;
  }

  function check(req: Request, _server: { upgrade?: unknown }): Response | null {
    const refused = checkSignedOut(req);
    if (refused) return refused;

    // The page tells "your 30 days ended" from "signed out" by this text.
    const session = lookUp(req);
    if (session === "expired") return new Response("Session expired", { status: 401 });
    if (session === "none") return new Response("Unauthorized", { status: 401 });
    return null;
  }

  // The one place a session row is written.
  function newSession(browser: string | null, method: SessionMethod): SessionTokens {
    deleteExpired.run(isoNow());
    const tokens = { cookie: randomHex(32), page: randomHex(32) };
    const madeAt = now();
    const endsAt = new Date(madeAt + SESSION_LIFETIME_MS).toISOString();
    insertSession.run(sha256(tokens.cookie), sha256(tokens.page), new Date(madeAt).toISOString(), endsAt, browser, method);
    return tokens;
  }

  function codeWorks(code: string): boolean {
    if (setupCodeUsed) return false;
    if (now() > setupCodeExpiresAt) return false;
    return sameSecret(code, setupCode);
  }

  function redeem(code: string, opener: LinkOpener = {}): SessionTokens | null {
    if (!codeWorks(code)) return null;
    setupCodeUsed = true;
    if (opts.setupCodeFile) rmSync(opts.setupCodeFile, { force: true });

    // A browser that is already signed in trades its session for the new one,
    // so opening link after link (dev mode does) never piles up sessions. Only
    // once the code proved good: a bad link must not sign anyone out. Every
    // live session its cookies name goes, as a planted cookie can sit first.
    const replaced = readCookies(opener.cookie ?? null, cookieName).map(sha256).filter((hash) => hasSession(hash));
    if (replaced.length > 0) end(replaced, false);

    return newSession(opener.browser ?? null, "link");
  }

  function sessionCookie(token: string): string {
    return `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_LIFETIME_MS / 1000}`;
  }

  // Sent at sign-out, so the browser drops the cookie.
  function clearedCookie(): string {
    return `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }

  function sessionOf(req: Request): LiveSession | null {
    const row = lookUp(req);
    if (typeof row === "string") return null;
    return { hash: row.token_hash, expiresAt: Date.parse(row.expires_at) };
  }

  function hasSession(hash: string): boolean {
    const row = findSession.get(hash);
    return row !== null && row.expires_at > isoNow();
  }

  function listSessions(req: Request): SessionInfo[] {
    const current = sessionOf(req)?.hash;
    return liveSessions.all(isoNow()).map((row) => ({
      id: row.token_hash.slice(0, 16),
      browser: row.browser ?? "",
      method: row.method,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      current: row.token_hash === current,
    }));
  }

  // The rows go first, so a listener that looks a session up finds it gone.
  function end(hashes: string[], everywhere: boolean): void {
    for (const hash of hashes) deleteSession.run(hash);
    for (const listener of sessionsEnded) listener(hashes, everywhere);
  }

  function signOut(req: Request): void {
    const session = sessionOf(req);
    if (session) end([session.hash], false);
  }

  // Returns how many sessions ended. "all" also voids the unused link: one
  // redeemed a minute later would undo "sign out everywhere".
  function revoke(id: string | "all"): number {
    const everywhere = id === "all";
    const live = liveSessions.all(isoNow());
    const ended = live.filter((row) => everywhere || row.token_hash.slice(0, 16) === id);
    if (everywhere) {
      setupCodeUsed = true;
      if (opts.setupCodeFile) rmSync(opts.setupCodeFile, { force: true });
    }
    end(ended.map((row) => row.token_hash), everywhere);
    return ended.length;
  }

  return {
    get setupCode() {
      return setupCode;
    },
    newSetupCode,
    check,
    checkSignedOut,
    codeWorks,
    redeem,
    sessionCookie,
    clearedCookie,
    sessionOf,
    hasSession,
    listSessions,
    signOut,
    revoke,
    onSessionsEnded: (listener) => void sessionsEnded.push(listener),
    newWindowSession: (browser) => newSession(browser, "window"),
  };
}
