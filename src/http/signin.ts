// The sign-in request machine (docs/spec/signin.md). A signed-out page asks,
// desk opens a window on its own screen, and the owner types the page's code
// there. A session needs both halves: the id, which only the page that asked
// receives, and the owner typing that request's code into desk's own window.
// Everything outside is passed in, so the rules run in tests without a screen.
// The three routes the signed-out page calls are at the end.
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Peer } from "./client-process.ts";
import type { Guard, SessionTokens } from "./guard.ts";
import { badRequest, readBody, withSecurityHeaders } from "./routes.ts";
import type { SignInWindow, WindowAnswer } from "./signin-dialog.ts";

export type { Peer, SignInWindow, WindowAnswer };
export type NoWindowReason = "no-screen" | "no-peer-check";

export type SignInDeps = {
  machine: string; // the host name the page shows
  user: string; // the account desk runs as
  now: () => number;
  after: (ms: number, run: () => void) => void; // a timer
  randomBytes: (count: number) => Uint8Array;
  windowProblem: () => NoWindowReason | null; // null when a window can be shown
  checkPeer: (req: Request) => Promise<Peer>;
  showWindow: (asker: string) => SignInWindow;
  newSession: (asker: string) => SessionTokens; // makes the session, returns its two tokens
};

type Ended = "declined" | "wrong-code" | "timed-out" | "cancelled" | "two-requests" | "no-window";
export type SignInState = "waiting" | "signed-in" | Ended | "gone";
export type StateAnswer = { state: Exclude<SignInState, "signed-in"> } | { state: "signed-in"; tokens: SessionTokens };
export type StartAnswer =
  | { status: 202; body: { id: string; code: string; expiresInSec: number; machine: string; asker: string } }
  | { status: 200; body: { window: false; machine: string; reason: NoWindowReason } }
  | { status: 403; body: { error: "not-owner"; reason: "other-user" | "desk-child" | "not-found"; user: string } }
  | { status: 409; body: { error: "two-requests" } }
  | { status: 429; body: { error: "too-many" | "busy"; retryInSec: number } }
  | { status: 400; body: { error: "aborted" } };

// "right-code": typed, not yet collected. The next state poll makes the session.
type Pairing = {
  id: string;
  code: string;
  asker: string;
  state: "waiting" | "right-code" | Ended;
  expiresAt: number;
  forgetAt: number;
  window: SignInWindow;
};

// No vowels, so no words, and no look-alikes (RFC 8628 section 6.1).
const CODE_LETTERS = "BCDFGHJKLMNPQRSTVWXZ";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const REQUEST_MS = 120_000;
const WINDOW_KILL_MS = 125_000; // the window gives up by itself at 120 s
const KEEP_ENDED_MS = 30_000; // so a slow poll can still read how it ended
const STARTS_PER_MINUTE = 3;
const STARTS_PER_HOUR = 12;
const BUSY: StartAnswer = { status: 429, body: { error: "busy", retryInSec: 3 } };

export type SignIn = ReturnType<typeof createSignIn>;

// The address a real client has: desk listens on 127.0.0.1 alone, and a
// browser, an ssh tunnel and Docker's forwarder all reach it from there. The
// second is the same address, as a dual-stack socket would print it.
const LOOPBACK = ["127.0.0.1", "::ffff:127.0.0.1"];

// Wraps the peer check, which finds the client by its port and takes its
// address to be 127.0.0.1. A client that comes from another address of this
// machine (its LAN address, or any 127.x on Linux) can use the port of another
// program's connection to desk, and would be judged, named and counted as
// that program. So such a client is refused before anything is looked up.
export function onlyFromLoopback(server: { requestIP(req: Request): { address: string } | null }, check: (req: Request) => Promise<Peer>) {
  return async (req: Request): Promise<Peer> => {
    const address = server.requestIP(req)?.address ?? "";
    if (!LOOPBACK.includes(address)) return { ok: false, reason: "not-found" };
    return check(req);
  };
}

export function createSignIn(deps: SignInDeps) {
  let pairings: Pairing[] = [];
  let isCheckingPeer = false;
  const startsByProgram = new Map<string, number[]>();

  function settle(pairing: Pairing, state: "right-code" | Ended): void {
    pairing.state = state;
    pairing.forgetAt = deps.now() + KEEP_ENDED_MS;
  }

  // desk ends the request itself, so its window may still be up. An answer
  // that window gives afterwards is dropped (see onAnswer).
  function end(pairing: Pairing, state: Ended): void {
    if (pairing.state === "waiting") pairing.window.close();
    settle(pairing, state);
  }

  function sweep(): void {
    const now = deps.now();
    for (const pairing of pairings) {
      const isOverdue = pairing.state === "waiting" && now >= pairing.expiresAt;
      if (isOverdue) end(pairing, "timed-out");
    }
    pairings = pairings.filter((pairing) => now < pairing.forgetAt);
  }

  // Compared in constant time: the id is the secret half of a sign-in.
  function find(id: string): Pairing | undefined {
    sweep();
    const given = Buffer.from(id);
    return pairings.find((pairing) => {
      const own = Buffer.from(pairing.id);
      return own.length === given.length && timingSafeEqual(own, given);
    });
  }

  // Counts this start for `program`, or returns how long it must wait.
  function secondsToWait(program: string): number {
    const now = deps.now();
    const lastHour = (startsByProgram.get(program) ?? []).filter((at) => now - at < HOUR_MS);
    const lastMinute = lastHour.filter((at) => now - at < MINUTE_MS);
    startsByProgram.set(program, lastHour);
    if (lastHour.length >= STARTS_PER_HOUR) return Math.ceil((lastHour[0]! + HOUR_MS - now) / 1000);
    if (lastMinute.length >= STARTS_PER_MINUTE) return Math.ceil((lastMinute[0]! + MINUTE_MS - now) / 1000);
    lastHour.push(now);
    return 0;
  }

  // The typed text is compared and dropped: the window takes focus, so it may
  // hold keystrokes meant for another app.
  function onAnswer(pairing: Pairing, answer: WindowAnswer): void {
    // A window slow to close must not sign in a request that already ended.
    if (pairing.state !== "waiting") return;
    // Nothing may have swept since 120 s: a page that stopped polling and a
    // window that outlived its own limit must not stretch the request.
    if (deps.now() >= pairing.expiresAt) return settle(pairing, "timed-out");
    if (typeof answer === "string") return settle(pairing, answer);
    const typed = answer.code.replace(/[\s-]/g, "").toUpperCase();
    // One try per window, so stray keystrokes can't work their way to the code.
    settle(pairing, typed === pairing.code ? "right-code" : "wrong-code");
  }

  async function start(req: Request): Promise<StartAnswer> {
    const problem = deps.windowProblem();
    if (problem) return { status: 200, body: { window: false, machine: deps.machine, reason: problem } };

    // One check at a time, so a flood of requests can't start a flood of them.
    if (isCheckingPeer) return BUSY;
    isCheckingPeer = true;
    const peer = await deps.checkPeer(req).finally(() => {
      isCheckingPeer = false;
    });
    // The connection the check looked at may belong to someone else by now.
    if (req.signal.aborted) return { status: 400, body: { error: "aborted" } };
    if (!peer.ok) return { status: 403, body: { error: "not-owner", reason: peer.reason, user: deps.user } };

    // Per asking program and after the peer check, so neither another user
    // nor a forwarder can use up the browser's tries.
    const retryInSec = secondsToWait(peer.asker);
    if (retryInSec > 0) return { status: 429, body: { error: "too-many", retryInSec } };

    sweep();
    // The owner has typed that request's code; a new start must not cancel it.
    if (pairings.some((pairing) => pairing.state === "right-code")) return BUSY;
    const waiting = pairings.find((pairing) => pairing.state === "waiting");
    if (waiting) {
      // Ending both can't be raced: whoever asked second, nobody is signed in.
      end(waiting, "two-requests");
      return { status: 409, body: { error: "two-requests" } };
    }

    const id = Buffer.from(deps.randomBytes(32)).toString("hex");
    // Modulo bias is fine: the code tells requests apart and is never guessed.
    const code = Array.from(deps.randomBytes(4), (byte) => CODE_LETTERS[byte % CODE_LETTERS.length]).join("");
    const expiresAt = deps.now() + REQUEST_MS;
    const window = deps.showWindow(peer.asker);
    const pairing: Pairing = { id, code, asker: peer.asker, state: "waiting", expiresAt, forgetAt: Infinity, window };
    pairings.push(pairing);
    window.answer.then((answer) => onAnswer(pairing, answer));
    deps.after(WINDOW_KILL_MS, sweep);
    return { status: 202, body: { id, code, expiresInSec: REQUEST_MS / 1000, machine: deps.machine, asker: peer.asker } };
  }

  function state(id: string): StateAnswer {
    const pairing = find(id);
    if (!pairing) return { state: "gone" };
    if (pairing.state !== "right-code") return { state: pairing.state };
    // The session is made here, once, for the page that holds the id.
    pairings = pairings.filter((other) => other !== pairing);
    return { state: "signed-in", tokens: deps.newSession(pairing.asker) };
  }

  function cancelPairing(pairing: Pairing): void {
    const isOpen = pairing.state === "waiting" || pairing.state === "right-code";
    if (isOpen) end(pairing, "cancelled");
  }

  function cancel(id: string): void {
    const pairing = find(id);
    if (pairing) cancelPairing(pairing);
  }

  // For "sign out everywhere": a sign-in that is half done ends too.
  function endAll(): void {
    pairings.forEach(cancelPairing);
  }

  return { start, state, cancel, endAll };
}

// The id travels in the body, never in a URL, so it can't reach the browser's
// history, a log or a Referer.
const idBody = z.object({ id: z.string().min(1).max(200) });

// Anyone on this machine can send to these routes with no session, and the
// bodies are an id or empty, so a big one is refused before any of it is read.
// A body with no length can't be checked up front, so it is refused too:
// browsers always send one with a JSON string.
const MAX_BODY_BYTES = 4096;

function bodyTooBig(req: Request): Response | null {
  const length = req.headers.get("content-length");
  if (length === null) return new Response("Length Required", { status: 411 });
  if (!(Number(length) <= MAX_BODY_BYTES)) return new Response("Payload Too Large", { status: 413 });
  return null;
}

// These three are how a signed-out page gets a session, so they ask the guard
// for its signed-out check: Host, Origin and JSON, and no session.
export function createSignInRoutes(guard: Guard, signIn: SignIn) {
  // "Sign out everywhere" has to include a sign-in that is half done, or a
  // code typed a moment later would undo it.
  guard.onSessionsEnded((_hashes, everywhere) => {
    if (everywhere) signIn.endAll();
  });

  async function postStart(req: Request): Promise<Response> {
    const answer = await signIn.start(req);
    return Response.json(answer.body, { status: answer.status });
  }

  async function postState(req: Request): Promise<Response> {
    const body = await readBody(req, idBody);
    if (typeof body === "string") return badRequest(body);
    const answer = signIn.state(body.id);
    if (answer.state !== "signed-in") return Response.json(answer);
    // The cookie goes out HttpOnly, where no script can read it. The page's
    // token comes in this body, once, for the page to keep in its own storage.
    const { cookie, page } = answer.tokens;
    return Response.json({ state: "signed-in", session: page }, { headers: { "set-cookie": guard.sessionCookie(cookie) } });
  }

  async function postCancel(req: Request): Promise<Response> {
    const body = await readBody(req, idBody);
    if (typeof body === "string") return badRequest(body);
    signIn.cancel(body.id);
    return Response.json({ ok: true });
  }

  const signedOut = (handler: (req: Request) => Response | Promise<Response>) => async (req: Request) =>
    withSecurityHeaders(guard.checkSignedOut(req) ?? bodyTooBig(req) ?? (await handler(req)));
  return {
    "/api/signin": { POST: signedOut(postStart) },
    "/api/signin/state": { POST: signedOut(postState) },
    "/api/signin/cancel": { POST: signedOut(postCancel) },
  };
}
