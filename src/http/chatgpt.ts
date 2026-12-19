// Sign in with ChatGPT's routes (docs/spec/chatgpt.md, decision 4, approved
// by the owner on 2026-12-18). Starting and signing out pass the full guard.
// The sign-in in progress lives only in memory: one at a time, for 10
// minutes, tied to the session that started it. OpenAI sends the browser
// back to /auth/callback, which can carry no session: it passes the guard's
// signed-out check, then proves itself with that sign-in's one-time state.
// It never makes a desk session. Review changes to this file as a guard
// rail, as signin.ts and setup.ts are.
import { timingSafeEqual } from "node:crypto";
import { verifyIdToken } from "../llm/chatgpt/id-token.ts";
import { authorizeUrl, discover, exchangeCode, isIssuedClientId, newSecrets, PLAN_SCOPE, redirectUriFor, SignInError, type SignInSecrets } from "../llm/chatgpt/oauth.ts";
import { NO_PLAN_USE } from "../llm/chatgpt/session.ts";
import type { Connection } from "../llm/connection.ts";
import type { Guard } from "./guard.ts";
import { withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
const PENDING_MS = 10 * 60_000;
const NOT_WAITING = "desk isn't waiting for this sign-in";

function sameSecret(given: string, own: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(own);
  return left.length === right.length && timingSafeEqual(left, right);
}
// clientId is null on a first sign-in, which registers desk.
type Pending = SignInSecrets & { redirectUri: string; clientId: string | null; sessionHash: string; startedAt: number };

export type ChatGptRouteDeps = { guard: Guard; connection: Connection; now?: () => number };

export function createChatGptRoutes(deps: ChatGptRouteDeps) {
  const { guard } = deps;
  // Read when a route runs, not here: a desk under test may give a stub connection.
  const signIn = () => deps.connection.chatgpt;
  const now = deps.now ?? Date.now;
  let pending: Pending | null = null;

  // Signing out, or "everywhere", voids a sign-in its session started.
  guard.onSessionsEnded((hashes) => {
    if (pending && hashes.includes(pending.sessionHash)) pending = null;
  });

  // The answer is the authorize URL, which holds the state and the PKCE
  // challenge, never the verifier. The page goes there in the same tab.
  async function start(req: Request): Promise<Response> {
    const sessionHash = guard.sessionOf(req)?.hash;
    if (!sessionHash) return new Response("Unauthorized", { status: 401 });
    // The guard let only 127.0.0.1:<desk's port> through, so this is desk's own port.
    const port = Number(req.headers.get("host")!.split(":")[1]);
    const secrets = newSecrets();
    const redirectUri = redirectUriFor(port);
    const { session, issuer, fetch } = signIn();
    const { hostId, clientId, loginHint } = session.registration();
    let url: string;
    try {
      const discovery = await discover(issuer, fetch);
      url = await authorizeUrl(discovery, { redirectUri, hostId, secrets, clientId, loginHint: loginHint ?? undefined });
    } catch (err) {
      const reason = err instanceof SignInError ? err.message : "desk couldn't start the ChatGPT sign-in.";
      return Response.json({ error: reason }, { status: 502 });
    }
    // A new start replaces the old one, whose state stops working.
    pending = { ...secrets, redirectUri, clientId, sessionHash, startedAt: now() };
    return Response.json({ url });
  }

  async function signOut(): Promise<Response> {
    pending = null;
    const { confirmed } = await signIn().session.signOut();
    return Response.json({ confirmed, chatgpt: signIn().session.status() });
  }

  // decision 4's steps 2 to 4. The state is checked before anything else, so
  // a page that makes the browser load this URL makes desk do nothing; a
  // sign-in that matches is used up here, so a replayed URL fails.
  function claim(params: URLSearchParams): Pending | null {
    const states = params.getAll("state");
    const isOurs = pending !== null && states.length === 1 && sameSecret(states[0]!, pending.state);
    if (!isOurs) return null;
    const started = pending!;
    pending = null;
    const isLive = now() - started.startedAt < PENDING_MS && guard.hasSession(started.sessionHash);
    return isLive ? started : null;
  }

  // Steps 5 to 10. Returns why it didn't work, or null once the tokens are saved.
  // No text from OpenAI goes into what is shown: a SignInError holds only desk's words.
  async function finish(params: URLSearchParams, started: Pending): Promise<string | null> {
    const { session, issuer, fetch } = signIn();
    // RFC 9207: an issuer named in the answer must be this one.
    if (params.getAll("iss").some((iss) => iss !== issuer)) return "ChatGPT's answer came from another issuer.";
    if (params.has("error")) return "You didn't allow desk.";
    const codes = params.getAll("code");
    if (codes.length !== 1) return "ChatGPT sent no sign-in code.";
    // A first sign-in must return desk's issued client id; a later one may leave it out but not change it.
    const returned = params.getAll("client_id");
    const isFirst = started.clientId === null;
    const clientId = started.clientId ?? returned[0] ?? "";
    const isChanged = returned.some((id) => id !== clientId);
    const isUnusable = returned.length > 1 || isChanged || !isIssuedClientId(clientId);
    if (isUnusable) return "ChatGPT sent a client id desk can't use.";
    // Saved before the exchange, so a failed exchange doesn't register desk twice.
    if (isFirst) session.saveClientId(clientId);
    try {
      const discovery = await discover(issuer, fetch);
      const exchange = { code: codes[0]!, redirectUri: started.redirectUri, clientId, verifier: started.verifier };
      const tokens = await exchangeCode(discovery, fetch, exchange, now());
      const account = await verifyIdToken(tokens.id!, discovery, fetch, { clientId, nonce: started.nonce, now: now() });
      session.saveSignIn(account, tokens);
      return tokens.scopes?.includes(PLAN_SCOPE) ? null : NO_PLAN_USE;
    } catch (err) {
      return err instanceof SignInError ? err.message : "desk couldn't finish the ChatGPT sign-in.";
    }
  }

  // The 400 says only that desk wasn't waiting, and nothing changes. Every
  // other answer goes back to Settings, which reads the outcome from /api/status.
  async function callback(req: Request): Promise<Response> {
    const params = new URL(req.url).searchParams;
    const started = claim(params);
    if (!started) return new Response(NOT_WAITING, { status: 400 });
    const problem = await finish(params, started);
    if (problem) signIn().session.noteProblem(problem);
    return new Response(null, { status: 303, headers: { location: "/#settings", "referrer-policy": "no-referrer" } });
  }

  const owner = (handler: (req: Request) => Promise<Response>) => async (req: Request, server: Server) => withSecurityHeaders(guard.check(req, server) ?? (await handler(req)));
  return {
    "/api/chatgpt/signin": { POST: owner(start) },
    "/api/chatgpt/signout": { POST: owner(signOut) },
    // The guard's signed-out check first: Host must be 127.0.0.1:<port> (421 otherwise).
    "/auth/callback": { GET: async (req: Request) => withSecurityHeaders(guard.checkSignedOut(req) ?? (await callback(req))) },
  };
}
