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
];

// What /setup knows about whoever opened a link: the program's name, which
// the peer check read from the kernel, and the request's Cookie header.
export type LinkOpener = { browser?: string; cookie?: string | null };

export type Guard = {
  readonly setupCode: string; // the newest code
  newSetupCode(): string;
  check(req: Request, server: { upgrade?: unknown }): Response | null;
  codeWorks(code: string): boolean; // would redeem accept it now? Uses nothing up.
  redeem(code: string, opener?: LinkOpener): string | null;
  sessionCookie(token: string): string;
};

const SETUP_CODE_LIFETIME_MS = 10 * 60 * 1000;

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

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const pair of header.split(";")) {
    const [key, ...rest] = pair.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function isJson(contentType: string | null): boolean {
  const mediaType = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return mediaType === "application/json";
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
  const allowedHosts = [`127.0.0.1:${opts.port}`, `localhost:${opts.port}`];
  const allowedOrigins = allowedHosts.map((host) => `http://${host}`);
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

  const findSession = opts.db.query<{ token_hash: string }, [string]>(
    "SELECT token_hash FROM sessions WHERE token_hash = ?",
  );
  const insertSession = opts.db.query("INSERT INTO sessions (token_hash, created_at, browser, method) VALUES (?, ?, ?, 'link')");
  const deleteSession = opts.db.query("DELETE FROM sessions WHERE token_hash = ?");

  function check(req: Request, _server: { upgrade?: unknown }): Response | null {
    // A rebound DNS name reaches 127.0.0.1 but carries the attacker's Host.
    const host = req.headers.get("host") ?? "";
    if (!allowedHosts.includes(host)) return new Response("Misdirected request", { status: 421 });

    // WebSockets skip CORS entirely, so an upgrade must prove its origin like a POST.
    const isUpgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    const isSafeMethod = req.method === "GET" || req.method === "HEAD";
    const origin = req.headers.get("origin") ?? "";
    const needsOrigin = isUpgrade || !isSafeMethod;
    if (needsOrigin && !allowedOrigins.includes(origin)) return new Response("Forbidden origin", { status: 403 });

    // HTML forms can only send form or text bodies, never application/json.
    if (!isSafeMethod && !isJson(req.headers.get("content-type"))) {
      return new Response("Body must be application/json", { status: 415 });
    }

    const path = new URL(req.url).pathname;
    const isSetup = req.method === "GET" && path === "/setup";
    if (isSetup) return null;

    // Looking up by hash leaks timing only about the hash, which reveals nothing usable about the token.
    const token = readCookie(req.headers.get("cookie"), cookieName);
    const hasSession = token !== null && findSession.get(sha256(token)) !== null;
    if (!hasSession) return new Response("Unauthorized", { status: 401 });
    return null;
  }

  function codeWorks(code: string): boolean {
    if (setupCodeUsed) return false;
    if (now() > setupCodeExpiresAt) return false;
    return sameSecret(code, setupCode);
  }

  function redeem(code: string, opener: LinkOpener = {}): string | null {
    if (!codeWorks(code)) return null;
    setupCodeUsed = true;
    if (opts.setupCodeFile) rmSync(opts.setupCodeFile, { force: true });

    // A browser that is already signed in trades its session for the new one,
    // so opening link after link (dev mode does) never piles up sessions. Only
    // once the code proved good: a bad link must not sign anyone out.
    const replaced = readCookie(opener.cookie ?? null, cookieName);
    if (replaced !== null) deleteSession.run(sha256(replaced));

    const token = randomHex(32);
    insertSession.run(sha256(token), new Date().toISOString(), opener.browser ?? null);
    return token;
  }

  function sessionCookie(token: string): string {
    return `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`;
  }

  return {
    get setupCode() {
      return setupCode;
    },
    newSetupCode,
    check,
    codeWorks,
    redeem,
    sessionCookie,
  };
}
