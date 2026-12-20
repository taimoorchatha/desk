// Sign in with ChatGPT's routes (docs/spec/chatgpt.md, decision 4, approved
// by the owner on 2026-12-18). Starting and signing out pass the full guard.
// The sign-in in progress waits in oauth-callback.ts's table: one at a time,
// for 10 minutes, tied to the session that started it. OpenAI sends the
// browser back to /auth/callback, which checks the state there and then runs
// this file's steps 5 to 10. Review changes to this file as a guard rail, as
// signin.ts and setup.ts are.
import { verifyIdToken } from "../llm/chatgpt/id-token.ts";
import { authorizeUrl, discover, exchangeCode, isIssuedClientId, newSecrets, PLAN_SCOPE, redirectUriFor, SignInError, type SignInSecrets } from "../llm/chatgpt/oauth.ts";
import { NO_PLAN_USE } from "../llm/chatgpt/session.ts";
import type { Connection } from "../llm/connection.ts";
import type { Guard } from "./guard.ts";
import { pendingSignIns } from "./oauth-callback.ts";
import { withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
const FLOW = "chatgpt";

// clientId is null on a first sign-in, which registers desk.
type Pending = SignInSecrets & { redirectUri: string; clientId: string | null };

export type ChatGptRouteDeps = { guard: Guard; connection: Connection; now?: () => number };

export function createChatGptRoutes(deps: ChatGptRouteDeps) {
  const { guard } = deps;
  // Read when a route runs, not here: a desk under test may give a stub connection.
  const signIn = () => deps.connection.chatgpt;
  const now = deps.now ?? Date.now;
  const signIns = pendingSignIns(guard);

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
    const started: Pending = { ...secrets, redirectUri, clientId };
    signIns.begin({ flow: FLOW, state: secrets.state, sessionHash, finish: (params) => callback(params, started) });
    return Response.json({ url });
  }

  async function signOut(): Promise<Response> {
    signIns.cancel(FLOW);
    const { confirmed } = await signIn().session.signOut();
    return Response.json({ confirmed, chatgpt: signIn().session.status() });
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
    const clientId = started.clientId ?? returned[0] ?? "";
    const isChanged = returned.some((id) => id !== clientId);
    const isUnusable = returned.length > 1 || isChanged || !isIssuedClientId(clientId);
    if (isUnusable) return "ChatGPT sent a client id desk can't use.";
    // Saved before the exchange, so a failed exchange doesn't register desk twice.
    if (started.clientId === null) session.saveClientId(clientId);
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

  // Every answer goes back to Model providers, where ChatGPT's row reads the outcome from /api/status.
  async function callback(params: URLSearchParams, started: Pending): Promise<string> {
    const problem = await finish(params, started);
    if (problem) signIn().session.noteProblem(problem);
    return "/#settings/providers";
  }

  const owner = (handler: (req: Request) => Promise<Response>) => async (req: Request, server: Server) => withSecurityHeaders(guard.check(req, server) ?? (await handler(req)));
  return {
    "/api/chatgpt/signin": { POST: owner(start) },
    "/api/chatgpt/signout": { POST: owner(signOut) },
    ...signIns.routes,
  };
}
