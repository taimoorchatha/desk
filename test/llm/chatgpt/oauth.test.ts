import { expect, test } from "bun:test";
import { authorizeUrl, type Discovery, discover, exchangeCode, type Fetch, ISSUER, isIssuedClientId, newSecrets, pkceChallenge, RESOURCE, redirectUriFor, refreshTokens, revokeToken, SCOPES, SignInError, scrubTokens } from "../../../src/llm/chatgpt/oauth.ts";
import { createFakeOAuth, FAKE_CLIENT_ID } from "./fake-oauth.ts";

const DISCOVERY: Discovery = {
  issuer: ISSUER,
  authorize: `${ISSUER}/api/accounts/authorize`,
  token: `${ISSUER}/api/accounts/oauth/token`,
  revoke: `${ISSUER}/api/accounts/oauth/revoke`,
  jwks: `${ISSUER}/.well-known/jwks.json`,
};
const HOST_ID = "urn:uuid:5b1d2c1e-0d7e-4a57-9a3e-6f3a1b2c3d4e";

function params(url: string): Record<string, string> {
  return Object.fromEntries(new URL(url).searchParams);
}

test("a first sign-in registers desk by name, with PKCE, state and nonce", async () => {
  const secrets = newSecrets();
  const url = await authorizeUrl(DISCOVERY, { redirectUri: redirectUriFor(4142), hostId: HOST_ID, secrets, clientId: null, loginHint: "t@example.com" });
  expect(url.startsWith(`${ISSUER}/api/accounts/authorize?`)).toBe(true);
  expect(params(url)).toEqual({
    response_type: "code",
    client_id: "dynamic_agent_client",
    redirect_uri: "http://127.0.0.1:4142/auth/callback",
    scope: SCOPES,
    resource: "https://api.openai.com/v1",
    state: secrets.state,
    nonce: secrets.nonce,
    code_challenge: await pkceChallenge(secrets.verifier),
    code_challenge_method: "S256",
    ext_agent_host_id: HOST_ID,
    agent_name_hint: "desk",
  });
  expect(url).not.toContain(secrets.verifier);
});

test("a later sign-in sends the issued client id and the email hint, and no name", async () => {
  const secrets = newSecrets();
  const url = await authorizeUrl(DISCOVERY, { redirectUri: redirectUriFor(4142), hostId: HOST_ID, secrets, clientId: "oaiapp_abc", loginHint: "t@example.com" });
  const sent = params(url);
  expect(sent.client_id).toBe("oaiapp_abc");
  expect(sent.login_hint).toBe("t@example.com");
  expect(sent.ext_agent_host_id).toBe(HOST_ID);
  expect("agent_name_hint" in sent).toBe(false);
});

test("the PKCE challenge is the verifier's SHA-256, and each attempt's secrets are fresh", async () => {
  // RFC 7636 appendix B's example.
  expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  const [a, b] = [newSecrets(), newSecrets()];
  expect(new Set([a.state, a.verifier, a.nonce, b.state, b.verifier, b.nonce]).size).toBe(6);
  expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
});

test("only an issued client id is kept", () => {
  expect(isIssuedClientId("oaiapp_abc-123")).toBe(true);
  expect(isIssuedClientId("dynamic_agent_client")).toBe(false);
  expect(isIssuedClientId("oaiapp/../x")).toBe(false);
  expect(isIssuedClientId("")).toBe(false);
});

function serveDiscovery(doc: Record<string, string>): { fetch: Fetch; asked: RequestInit[] } {
  const asked: RequestInit[] = [];
  const fetch: Fetch = async (url, init) => {
    asked.push(init);
    expect(url).toBe(`${ISSUER}/.well-known/openid-configuration`);
    return Response.json(doc);
  };
  return { fetch, asked };
}

const OPENAI_DOC = {
  issuer: ISSUER,
  authorization_endpoint: DISCOVERY.authorize,
  token_endpoint: DISCOVERY.token,
  revocation_endpoint: DISCOVERY.revoke,
  jwks_uri: DISCOVERY.jwks,
};

test("discovery reads the endpoints and refuses to follow a redirect", async () => {
  const served = serveDiscovery(OPENAI_DOC);
  expect(await discover(ISSUER, served.fetch)).toEqual(DISCOVERY);
  expect(served.asked[0]!.redirect).toBe("error");
  expect(served.asked[0]!.signal).toBeInstanceOf(AbortSignal);
});

test("discovery naming another issuer, or an endpoint off the issuer's origin, is refused", async () => {
  const otherIssuer = serveDiscovery({ ...OPENAI_DOC, issuer: "https://auth.example.com" });
  await expect(discover(ISSUER, otherIssuer.fetch)).rejects.toMatchObject({ outcome: "refused" });
  const foreignToken = serveDiscovery({ ...OPENAI_DOC, token_endpoint: "https://auth.openai.com.example.com/token" });
  await expect(discover(ISSUER, foreignToken.fetch)).rejects.toMatchObject({ outcome: "refused" });
  const plainHttp = serveDiscovery({ ...OPENAI_DOC, jwks_uri: "http://auth.openai.com/.well-known/jwks.json" });
  await expect(discover(ISSUER, plainHttp.fetch)).rejects.toMatchObject({ outcome: "refused" });
});

test("an unreachable sign-in server is 'try again', not 'signed out'", async () => {
  const down: Fetch = async () => {
    throw new TypeError("connection refused");
  };
  await expect(discover(ISSUER, down)).rejects.toMatchObject({ outcome: "retry" });
  const failing: Fetch = async () => new Response("", { status: 503 });
  await expect(discover(ISSUER, failing)).rejects.toMatchObject({ outcome: "retry" });
});

async function signedIn(fake = createFakeOAuth()) {
  const secrets = newSecrets();
  const redirectUri = redirectUriFor(4142);
  const callback = new URL(fake.approve(await authorizeUrl(DISCOVERY, { redirectUri, hostId: HOST_ID, secrets, clientId: null }), "allow"));
  const code = callback.searchParams.get("code")!;
  const tokens = await exchangeCode(DISCOVERY, fake.fetch, { code, redirectUri, clientId: FAKE_CLIENT_ID, verifier: secrets.verifier }, 1_000);
  return { fake, tokens, code, redirectUri, secrets };
}

test("the code is exchanged with the verifier and the same redirect URI, once", async () => {
  const { fake, tokens, code, redirectUri, secrets } = await signedIn();
  expect(tokens).toMatchObject({ expiresAt: 1_000 + 3_600_000, scopes: SCOPES.split(" "), earliestRefreshAt: null });
  expect(fake.log.at(-1)).toEqual({ path: "/api/accounts/oauth/token", grant_type: "authorization_code", redirect_uri: redirectUri, client_id: FAKE_CLIENT_ID, resource: RESOURCE });
  const again = exchangeCode(DISCOVERY, fake.fetch, { code, redirectUri, clientId: FAKE_CLIENT_ID, verifier: secrets.verifier }, 1_000);
  await expect(again).rejects.toMatchObject({ outcome: "ended" });
});

test("a refresh sends no scope, rotates the refresh token, and a reused one has ended", async () => {
  const { fake, tokens } = await signedIn();
  const next = await refreshTokens(DISCOVERY, fake.fetch, { refreshToken: tokens.refresh, clientId: FAKE_CLIENT_ID }, 5_000);
  expect(next.refresh).not.toBe(tokens.refresh);
  expect(next).toMatchObject({ expiresAt: 5_000 + 3_600_000, scopes: null, id: null });
  expect(fake.log.at(-1)).toEqual({ path: "/api/accounts/oauth/token", grant_type: "refresh_token", client_id: FAKE_CLIENT_ID, resource: RESOURCE, refresh_token: "1" });
  const reused = refreshTokens(DISCOVERY, fake.fetch, { refreshToken: tokens.refresh, clientId: FAKE_CLIENT_ID }, 0);
  await expect(reused).rejects.toMatchObject({ outcome: "ended", message: expect.stringContaining("refresh_token_reused") });
});

// The refresh token has rotated by the time the times are read, so odd ones are cut or ignored, never refused.
test("a lifetime over 30 days is cut, and an earliest time outside now to expiry is ignored", async () => {
  const { fake, tokens } = await signedIn();
  const now = 1_700_000_000_000;
  const refresh = (refreshToken: string) => refreshTokens(DISCOVERY, fake.fetch, { refreshToken, clientId: FAKE_CLIENT_ID }, now);
  fake.control.accessSeconds = 1e300;
  fake.control.earliestRefreshAt = now;
  const huge = await refresh(tokens.refresh);
  expect(huge).toMatchObject({ expiresAt: now + 30 * 24 * 3_600_000, earliestRefreshAt: null });
  fake.control.accessSeconds = 3600;
  fake.control.earliestRefreshAt = now / 1000 - 60;
  const past = await refresh(huge.refresh);
  expect(past.earliestRefreshAt).toBeNull();
  fake.control.earliestRefreshAt = now / 1000 + 60;
  expect((await refresh(past.refresh)).earliestRefreshAt).toBe(now + 60_000);
});

test("a 5xx is 'try again', and an error never quotes the server", async () => {
  const { fake, tokens } = await signedIn();
  fake.control.failNext.push(503);
  const failed = refreshTokens(DISCOVERY, fake.fetch, { refreshToken: tokens.refresh, clientId: FAKE_CLIENT_ID }, 0);
  await expect(failed).rejects.toMatchObject({ outcome: "retry", message: expect.not.stringContaining("fake says") });
});

test("revoke is confirmed by a 200, retried once on a 5xx or a network error", async () => {
  const { fake, tokens } = await signedIn();
  const args = { refreshToken: tokens.refresh, clientId: FAKE_CLIENT_ID };
  fake.control.failNext.push(502);
  expect(await revokeToken(DISCOVERY, fake.fetch, args)).toBe(true);
  expect(fake.log.at(-1)).toEqual({ path: "/api/accounts/oauth/revoke", token_type_hint: "refresh_token", client_id: FAKE_CLIENT_ID, token: "1" });
  await expect(refreshTokens(DISCOVERY, fake.fetch, args, 0)).rejects.toMatchObject({ outcome: "ended" });
  fake.control.failNext.push(500, 500);
  expect(await revokeToken(DISCOVERY, fake.fetch, args)).toBe(false);
  fake.control.down = true;
  expect(await revokeToken(DISCOVERY, fake.fetch, args)).toBe(false);
});

test("text is scrubbed of each token", async () => {
  const { tokens } = await signedIn();
  const text = `a ${tokens.access} b ${tokens.refresh} c ${tokens.id}`;
  expect(scrubTokens(text, tokens)).toBe("a [key] b [key] c [key]");
});

test("the fake's authorize page sends the browser back to desk with the owner's choice", async () => {
  const fake = createFakeOAuth();
  const url = await authorizeUrl(DISCOVERY, { redirectUri: redirectUriFor(4142), hostId: HOST_ID, secrets: newSecrets(), clientId: null });
  const page = await (await fake.handle(new Request(url))).text();
  const links = [...page.matchAll(/href="([^"]+)"/g)].map((match) => `${ISSUER}${match[1]!.replaceAll("&amp;", "&")}`);
  expect(links).toHaveLength(3);
  const back = new URL((await fake.handle(new Request(links[1]!))).headers.get("location")!);
  expect(`${back.origin}${back.pathname}`).toBe("http://127.0.0.1:4142/auth/callback");
  expect(back.searchParams.get("error")).toBe("access_denied");
  const allowed = new URL((await fake.handle(new Request(links[0]!))).headers.get("location")!);
  expect(allowed.searchParams.get("client_id")).toBe(FAKE_CLIENT_ID);
  expect(allowed.searchParams.get("code")).toBeTruthy();
});
