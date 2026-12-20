// GET /auth/callback, the one way back to desk from an OAuth sign-in desk
// started: Sign in with ChatGPT and each connector's (docs/spec/chatgpt.md
// decision 4, docs/spec/connectors.md decision 7, audit row CN-3; the owner
// approved both on 2026-12-18). The browser comes back with no session, so
// the route passes only the guard's signed-out check, then proves itself with
// a pending sign-in's one-time state: one that the owner's session started,
// under 10 minutes ago, while that session lives. Then that sign-in's own
// finish runs. It never makes a desk session or sets a cookie. Review changes
// to this file as a guard rail (it is in GUARD_RAILS).
import { timingSafeEqual } from "node:crypto";
import type { Guard } from "./guard.ts";
import { withSecurityHeaders } from "./routes.ts";

const PENDING_MS = 10 * 60_000;
// One per flow, and a few flows at once at most, so each state is compared with every one.
const MAX_PENDING = 4;
const NOT_WAITING = "desk isn't waiting for this sign-in";

// Does the flow's own steps with the callback's query, and answers where the
// browser goes next. Its words never come from the sign-in server.
export type Finish = (params: URLSearchParams) => Promise<string>;

// flow names one sign-in that can be waiting: "chatgpt", or "connector:<id>".
type Pending = { state: string; flow: string; sessionHash: string; startedAt: number; finish: Finish };

function sameSecret(given: string, own: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(own);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createPendingSignIns(guard: Guard, now: () => number = Date.now) {
  let pending: Pending[] = [];

  // Signing out, or "everywhere", voids every sign-in its session started.
  guard.onSessionsEnded((hashes) => {
    pending = pending.filter((each) => !hashes.includes(each.sessionHash));
  });

  // A new start replaces its flow's old one, whose state stops working. Past
  // the cap the oldest goes, so the table never grows.
  function begin(sign: { flow: string; state: string; sessionHash: string; finish: Finish }): void {
    const others = pending.filter((each) => each.flow !== sign.flow);
    pending = [...others, { ...sign, startedAt: now() }].slice(-MAX_PENDING);
  }

  function cancel(flow: string): void {
    pending = pending.filter((each) => each.flow !== flow);
  }

  // Steps 2 to 4 of chatgpt.md's order. The state is checked before anything
  // else, so a page that makes the browser load this URL makes desk do
  // nothing; a sign-in that matches is used up here, so a replayed URL fails.
  function claim(params: URLSearchParams): Pending | null {
    const states = params.getAll("state");
    if (states.length !== 1) return null;
    let found: Pending | null = null;
    // Every pending state is compared, so the time taken says nothing about which matched.
    for (const each of pending) {
      if (sameSecret(states[0]!, each.state)) found = each;
    }
    if (!found) return null;
    pending = pending.filter((each) => each !== found);
    const isLive = now() - found.startedAt < PENDING_MS && guard.hasSession(found.sessionHash);
    return isLive ? found : null;
  }

  // The 400 says only that desk wasn't waiting, and nothing changes. Every
  // other answer goes where the flow says, which reads the outcome itself.
  async function callback(req: Request): Promise<Response> {
    const params = new URL(req.url).searchParams;
    const started = claim(params);
    if (!started) return new Response(NOT_WAITING, { status: 400 });
    const location = await started.finish(params);
    return new Response(null, { status: 303, headers: { location, "referrer-policy": "no-referrer" } });
  }

  // Step 1, the guard's signed-out check: Host must be 127.0.0.1:<port> (421 otherwise).
  const routes = {
    "/auth/callback": { GET: async (req: Request) => withSecurityHeaders(guard.checkSignedOut(req) ?? (await callback(req))) },
  };

  return { begin, cancel, routes };
}

export type PendingSignIns = ReturnType<typeof createPendingSignIns>;

const tables = new WeakMap<Guard, PendingSignIns>();

// ChatGPT's routes and the connectors' are made in different places, so each
// finds the table through the guard: one desk, one guard, one table, one route.
export function pendingSignIns(guard: Guard): PendingSignIns {
  const found = tables.get(guard);
  if (found) return found;
  const made = createPendingSignIns(guard);
  tables.set(guard, made);
  return made;
}
