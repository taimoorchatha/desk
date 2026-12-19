// A fake of OpenAI's Sign in with ChatGPT server (docs/spec/chatgpt.md, decision
// 10). Tests reach it through `fetch`, so the code under test keeps OpenAI's
// real URLs. Its log holds each request's parameters, never a token's value:
// a refresh token shows as its number in the order it was issued.
// `bun test/llm/chatgpt/fake-oauth.ts [port] [access seconds]` serves it for
// the golden paths (G364 to G372), with DESK_CHATGPT_FAKE pointing at it.
import { verifyIdToken } from "../../../src/llm/chatgpt/id-token.ts";
import { authorizeUrl, discover, exchangeCode, type Fetch, ISSUER, newSecrets, PLAN_SCOPE, pkceChallenge, RESOURCE, redirectUriFor, SCOPES } from "../../../src/llm/chatgpt/oauth.ts";
import type { createChatGptSession } from "../../../src/llm/chatgpt/session.ts";

export const FAKE_CLIENT_ID = "oaiapp_fake123";
export const FAKE_ACCOUNT = { sub: "user-fake-1", email: "t@example.com" };
type Choice = "allow" | "deny" | "no-plan";
type PendingCode = { challenge: string; redirectUri: string; clientId: string; nonce: string; scope: string };
type Refresh = { number: number; clientId: string; used: boolean; revoked: boolean };
const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function newKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(RSA, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
}

export async function signJwt(key: CryptoKey, header: Record<string, unknown>, claims: Record<string, unknown>): Promise<string> {
  const signed = `${part(header)}.${part(claims)}`;
  const signature = await crypto.subtle.sign(RSA, key, new TextEncoder().encode(signed));
  return `${signed}.${Buffer.from(signature).toString("base64url")}`;
}

export function createFakeOAuth(issuer = ISSUER) {
  const log: Record<string, string>[] = [];
  const codes = new Map<string, PendingCode>();
  const refreshes = new Map<string, Refresh>();
  const issued: string[] = [];
  const control = { accessSeconds: 3600, down: false, failNext: [] as number[], refuseRefresh: false, earliestRefreshAt: null as number | null };
  const keys = newKeyPair();
  const fail = (status: number, error: string) => Response.json({ error, error_description: `fake says ${error}` }, { status });

  // What OpenAI would redirect the browser to after the owner chose.
  function approve(authorizeUrl: string, choice: Choice): string {
    const asked = Object.fromEntries(new URL(authorizeUrl).searchParams);
    log.push({ path: "/api/accounts/authorize", ...asked });
    const back = new URL(asked.redirect_uri!);
    back.searchParams.set("state", asked.state!);
    back.searchParams.set("iss", issuer);
    if (choice === "deny") return back.searchParams.set("error", "access_denied"), back.toString();
    const isFirst = asked.client_id === "dynamic_agent_client";
    const clientId = isFirst ? FAKE_CLIENT_ID : asked.client_id!;
    const scope = choice === "allow" ? SCOPES : SCOPES.replace(` ${PLAN_SCOPE}`, "");
    const code = `code-${crypto.randomUUID()}`;
    codes.set(code, { challenge: asked.code_challenge!, redirectUri: asked.redirect_uri!, clientId, nonce: asked.nonce!, scope });
    back.searchParams.set("code", code);
    if (isFirst) back.searchParams.set("client_id", clientId);
    return back.toString();
  }

  // An ID token as OpenAI's would be, signed with the fake's key; tests override a claim or the header.
  async function idToken(claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const standard = { iss: issuer, aud: FAKE_CLIENT_ID, ...FAKE_ACCOUNT, iat: now, exp: now + 3600 };
    return signJwt((await keys).privateKey, { alg: "RS256", kid: "fake-key-1", ...header }, { ...standard, ...claims });
  }

  function issue(clientId: string, scope: string | null, idToken: string | null): Response {
    const access = `fake-access-${crypto.randomUUID()}`;
    const refresh = `fake-refresh-${crypto.randomUUID()}`;
    issued.push(access, refresh, ...(idToken ? [idToken] : []));
    refreshes.set(refresh, { number: refreshes.size + 1, clientId, used: false, revoked: false });
    const answer = { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: control.accessSeconds };
    const earliest = control.earliestRefreshAt === null ? {} : { earliest_refresh_at: control.earliestRefreshAt };
    return Response.json({ ...answer, ...earliest, ...(idToken ? { id_token: idToken } : {}), ...(scope ? { scope } : {}) });
  }

  async function exchange(form: Record<string, string>): Promise<Response> {
    const pending = codes.get(form.code ?? "");
    codes.delete(form.code ?? "");
    if (!pending) return fail(400, "invalid_grant");
    const isPkceGood = (await pkceChallenge(form.code_verifier ?? "")) === pending.challenge;
    const isSameClient = form.redirect_uri === pending.redirectUri && form.client_id === pending.clientId;
    if (!isPkceGood || !isSameClient || form.resource !== RESOURCE) return fail(400, "invalid_grant");
    return issue(pending.clientId, pending.scope, await idToken({ aud: pending.clientId, nonce: pending.nonce }));
  }

  function refresh(form: Record<string, string>): Response {
    const known = refreshes.get(form.refresh_token ?? "");
    log.at(-1)!.refresh_token = String(known?.number ?? "unknown");
    if (!known || known.revoked || control.refuseRefresh) return fail(400, "invalid_grant");
    if (known.used) return fail(400, "refresh_token_reused");
    known.used = true;
    return issue(known.clientId, null, null);
  }

  // What the browser sees in the golden paths: one link per choice, each back to desk.
  function authorizePage(url: URL): Response {
    const choices = [["allow", "Allow"], ["deny", "Deny"], ["no-plan", "Allow without plan use"]];
    const query = url.search.slice(1).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
    const links = choices.map(([choice, label]) => `<p><a href="/api/accounts/authorize/choose?choice=${choice}&amp;${query}">${label}</a></p>`);
    return new Response(`<!DOCTYPE html><title>Fake ChatGPT sign-in</title><h1>Allow desk?</h1>${links.join("")}`, { headers: { "content-type": "text/html" } });
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/api/accounts/authorize") return authorizePage(url);
    if (path === "/api/accounts/authorize/choose") {
      const choice = url.searchParams.get("choice") as Choice;
      url.searchParams.delete("choice");
      return Response.redirect(approve(url.toString(), choice), 303);
    }
    if (path === "/.well-known/openid-configuration") {
      const api = `${issuer}/api/accounts`;
      return Response.json({ issuer, authorization_endpoint: `${api}/authorize`, token_endpoint: `${api}/oauth/token`, revocation_endpoint: `${api}/oauth/revoke`, jwks_uri: `${issuer}/.well-known/jwks.json` });
    }
    if (path === "/.well-known/jwks.json") {
      const jwk = await crypto.subtle.exportKey("jwk", (await keys).publicKey);
      return Response.json({ keys: [{ kty: "RSA", n: jwk.n, e: jwk.e, kid: "fake-key-1", alg: "RS256", use: "sig" }] });
    }
    const form = Object.fromEntries(new URLSearchParams(await req.text()));
    const { code: _code, code_verifier: _verifier, refresh_token: _refresh, token: _token, ...shown } = form;
    log.push({ path, ...shown });
    const status = control.failNext.shift();
    if (status) return fail(status, "server_error");
    if (path === "/api/accounts/oauth/revoke") {
      const known = refreshes.get(form.token ?? "");
      if (known) known.revoked = true;
      log.at(-1)!.token = String(known?.number ?? "unknown");
      return new Response("", { status: 200 });
    }
    if (form.grant_type === "authorization_code") return exchange(form);
    return refresh(form);
  }

  const fetch: Fetch = async (url, init) => {
    if (control.down) throw new TypeError("fetch failed");
    return handle(new Request(url, init));
  };
  return { fetch, handle, approve, idToken, log, issued, control };
}

// A whole sign-in as the callback route makes it, for tests that need one saved.
export async function signInThrough(session: ReturnType<typeof createChatGptSession>, fake: ReturnType<typeof createFakeOAuth>, issuer = ISSUER) {
  const discovery = await discover(issuer, fake.fetch);
  const { hostId, clientId } = session.registration();
  const secrets = newSecrets();
  const redirectUri = redirectUriFor(4142);
  const callback = new URL(fake.approve(await authorizeUrl(discovery, { redirectUri, hostId, secrets, clientId }), "allow")).searchParams;
  const issued = clientId ?? callback.get("client_id")!;
  session.saveClientId(issued);
  const tokens = await exchangeCode(discovery, fake.fetch, { code: callback.get("code")!, redirectUri, clientId: issued, verifier: secrets.verifier }, Date.now());
  session.saveSignIn(await verifyIdToken(tokens.id!, discovery, fake.fetch, { clientId: issued, nonce: secrets.nonce, now: Date.now() }), tokens);
  session.stop();
  return tokens;
}

if (import.meta.main) {
  let fake: ReturnType<typeof createFakeOAuth> | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: Number(process.argv[2] ?? 0), fetch: (req) => fake!.handle(req) });
  fake = createFakeOAuth(`http://127.0.0.1:${server.port}`);
  fake.control.accessSeconds = Number(process.argv[3] ?? 3600);
  console.log(`fake ChatGPT sign-in at http://127.0.0.1:${server.port}, access tokens last ${fake.control.accessSeconds} s`);
  let shown = 0;
  setInterval(() => {
    for (const entry of fake!.log.slice(shown)) console.log(JSON.stringify(entry));
    shown = fake!.log.length;
  }, 1000);
}
