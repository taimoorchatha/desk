import { expect, test } from "bun:test";
import {
  type AuthContext,
  type AuthServer,
  authorizeUrl,
  ConnectorAuthError,
  discoverAuth,
  exchangeCode,
  newSecrets,
  readChallenge,
  refreshTokens,
  registerClient,
  revokeToken,
} from "../../src/connectors/oauth.ts";
import { pkceChallenge as chatgptPkce } from "../../src/llm/chatgpt/oauth.ts";
import { createFakeOAuth, FAKE_ORIGIN } from "./fake-oauth.ts";

const SERVER = `${FAKE_ORIGIN}/mcp`;

function setup() {
  const fake = createFakeOAuth();
  const ctx: AuthContext = { name: "Fake", net: fake.net };
  const paths = () => fake.log.map((entry) => `${entry.method} ${entry.path}`);
  return { fake, ctx, paths };
}

async function refusal(promise: Promise<unknown>): Promise<{ message: string; outcome: string }> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ConnectorAuthError);
  return { message: (error as ConnectorAuthError).message, outcome: (error as ConnectorAuthError).outcome };
}

test("the challenge's resource_metadata and scope are read, quoted or not, and only from Bearer", () => {
  const notion = 'Bearer realm="OAuth", resource_metadata="https://mcp.notion.com/.well-known/oauth-protected-resource/mcp", scope="default"';
  expect(readChallenge(notion)).toEqual({ resourceMetadata: "https://mcp.notion.com/.well-known/oauth-protected-resource/mcp", scope: "default" });
  expect(readChallenge('bearer Scope="a \\"b\\"", resource_metadata=https://x.example/m')).toEqual({ resourceMetadata: "https://x.example/m", scope: 'a "b"' });
  expect(readChallenge('Basic scope="no", Bearer scope="yes"')).toEqual({ resourceMetadata: null, scope: "yes" });
  expect(readChallenge('Bearer scope="yes", Basic realm="x", resource_metadata="https://evil.example/"')).toEqual({ resourceMetadata: null, scope: "yes" });
  expect(readChallenge(null)).toEqual({ resourceMetadata: null, scope: null });
});

test("discovery reads both documents, path form first, and keeps what a sign-in needs", async () => {
  const { ctx, paths } = setup();
  const found = await discoverAuth(SERVER, null, ctx);
  const at = (path: string) => `${FAKE_ORIGIN}${path}`;
  const endpoints = { authorize: at("/authorize"), token: at("/token"), registration: at("/register"), revocation: at("/revoke") };
  expect(found).toEqual({ resource: SERVER, issuer: FAKE_ORIGIN, ...endpoints, scope: "default", issRequired: true });
  expect(paths()).toEqual(["GET /.well-known/oauth-protected-resource/mcp", "GET /.well-known/oauth-authorization-server"]);
});

test("a 401's resource_metadata is the only place asked, and its scope wins", async () => {
  const { fake, ctx, paths } = setup();
  fake.routes["GET /pointed"] = () => Response.json({ ...fake.docs.resource, scopes_supported: ["a", "b"] });
  const found = await discoverAuth(SERVER, 'Bearer resource_metadata="/pointed", scope="read write"', ctx);
  expect(found.scope).toBe("read write");
  expect(paths()[0]).toBe("GET /pointed");
  fake.log.length = 0;
  fake.routes["GET /pointed"] = () => new Response("gone", { status: 404 });
  expect((await refusal(discoverAuth(SERVER, 'Bearer resource_metadata="/pointed"', ctx))).message).toBe("Fake doesn't say how to sign in to it.");
  expect(paths()).toEqual(["GET /pointed"]);
});

test("the well-known URLs are tried in the spec's order; with two scopes none is chosen", async () => {
  const { fake, ctx, paths } = setup();
  delete fake.routes["GET /.well-known/oauth-protected-resource/mcp"];
  fake.routes["GET /.well-known/oauth-protected-resource"] = () => Response.json({ ...fake.docs.resource, scopes_supported: ["a", "b"], authorization_servers: [`${FAKE_ORIGIN}/tenant`] });
  fake.routes["GET /tenant/.well-known/openid-configuration"] = () => Response.json({ ...fake.docs.server, issuer: `${FAKE_ORIGIN}/tenant` });
  const found = await discoverAuth(SERVER, null, ctx);
  expect(found.scope).toBeNull();
  expect(paths()).toEqual([
    "GET /.well-known/oauth-protected-resource/mcp",
    "GET /.well-known/oauth-protected-resource",
    "GET /.well-known/oauth-authorization-server/tenant",
    "GET /.well-known/openid-configuration/tenant",
    "GET /tenant/.well-known/openid-configuration",
  ]);
});

test("another resource, another issuer or no S256 stops the sign-in", async () => {
  const cases: [(docs: ReturnType<typeof createFakeOAuth>["docs"]) => void, string][] = [
    [(docs) => (docs.resource.resource = `${FAKE_ORIGIN}/other`), "Fake's sign-in names another server."],
    [(docs) => (docs.resource.resource = "https://elsewhere.example/mcp"), "Fake's sign-in names another server."],
    [(docs) => (docs.server.issuer = "https://elsewhere.example"), "Fake's sign-in server names another issuer."],
    [(docs) => (docs.server.code_challenge_methods_supported = ["plain"]), "Fake's sign-in doesn't support PKCE, so desk won't use it."],
    [(docs) => delete docs.server.code_challenge_methods_supported, "Fake's sign-in doesn't support PKCE, so desk won't use it."],
    [(docs) => delete docs.server.token_endpoint, "Fake's sign-in server sent nothing desk can read."],
  ];
  for (const [breakIt, message] of cases) {
    const { fake, ctx } = setup();
    breakIt(fake.docs);
    expect(await refusal(discoverAuth(SERVER, null, ctx))).toEqual({ message, outcome: "refused" });
  }
});

test("an endpoint at a refused address is refused at discovery, before the owner signs in", async () => {
  for (const key of ["token_endpoint", "registration_endpoint", "revocation_endpoint", "authorization_endpoint"]) {
    const { fake, ctx, paths } = setup();
    fake.docs.server[key] = "https://10.0.0.1/x";
    expect((await refusal(discoverAuth(SERVER, null, ctx))).message).toStartWith("Fake's sign-in: Refused: that address is on this machine or a private network.");
    expect(paths()).toHaveLength(2);
  }
});

test("a server desk can't reach is worth retrying, and a local one is refused", async () => {
  const { ctx } = setup();
  const down: AuthContext = { ...ctx, net: { ...ctx.net, fetch: () => Promise.reject(new Error("ECONNREFUSED")) } };
  expect(await refusal(discoverAuth(SERVER, null, down))).toEqual({ message: "desk couldn't reach Fake's sign-in server.", outcome: "retry" });
  expect((await refusal(discoverAuth("https://127.0.0.1/mcp", null, ctx))).outcome).toBe("refused");
});

const REDIRECT = "http://127.0.0.1:4199/auth/callback";

test("registration sends desk as a public native client and returns the issued id", async () => {
  const { fake, ctx } = setup();
  const server = await discoverAuth(SERVER, null, ctx);
  expect(await registerClient(server, REDIRECT, ctx)).toBe("fake-client-1");
  const sent = fake.log.at(-1)!;
  expect(sent.path).toBe("/register");
  expect(sent.fields).toEqual({
    client_name: "desk",
    redirect_uris: [REDIRECT],
    application_type: "native",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
});

test("registration that isn't offered, is refused, fails or answers badly stops with words", async () => {
  const { fake, ctx } = setup();
  const server = await discoverAuth(SERVER, null, ctx);
  const without = refusal(registerClient({ ...server, registration: null }, REDIRECT, ctx));
  expect(await without).toEqual({ message: "Fake doesn't let desk register itself. Give desk a client id for it in Settings.", outcome: "refused" });
  const answers: [Response, string, string][] = [
    [new Response("no", { status: 400 }), "Fake refused to register desk (400).", "refused"],
    [new Response("down", { status: 503 }), "Fake refused to register desk (503).", "retry"],
    [Response.json({ client_secret: "s" }), "Fake registered desk but sent no client id desk can read.", "refused"],
  ];
  for (const [answer, message, outcome] of answers) {
    fake.routes["POST /register"] = () => answer;
    expect(await refusal(registerClient(server, REDIRECT, ctx))).toEqual({ message, outcome });
  }
});

const FOUND: AuthServer = {
  resource: SERVER,
  issuer: FAKE_ORIGIN,
  authorize: `${FAKE_ORIGIN}/authorize?tenant=t1`,
  token: `${FAKE_ORIGIN}/token`,
  registration: null,
  revocation: null,
  scope: "default",
  issRequired: true,
};

test("the authorize URL holds exactly the spec's parameters, with an S256 challenge and never the verifier", async () => {
  const secrets = newSecrets();
  const url = await authorizeUrl(FOUND, { clientId: "fake-client-1", redirectUri: REDIRECT, secrets });
  expect(url.startsWith(`${FAKE_ORIGIN}/authorize?`)).toBe(true);
  expect([...new URL(url).searchParams]).toEqual([
    ["tenant", "t1"],
    ["response_type", "code"],
    ["client_id", "fake-client-1"],
    ["redirect_uri", REDIRECT],
    ["code_challenge", await chatgptPkce(secrets.verifier)],
    ["code_challenge_method", "S256"],
    ["state", secrets.state],
    ["resource", SERVER],
    ["scope", "default"],
  ]);
  expect(url).not.toContain(secrets.verifier);
  const unscoped = await authorizeUrl({ ...FOUND, scope: null }, { clientId: "c", redirectUri: REDIRECT, secrets });
  expect(new URL(unscoped).searchParams.has("scope")).toBe(false);
});

test("each attempt's state and verifier are 32 fresh random bytes", () => {
  const first = newSecrets();
  const second = newSecrets();
  for (const text of [first.state, first.verifier]) expect(text).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(new Set([first.state, first.verifier, second.state, second.verifier]).size).toBe(4);
});

const NOW = 1_800_000_000_000;

// Discovery, registration and the owner's Allow, up to the code desk redeems.
async function signedIn() {
  const { fake, ctx } = setup();
  const server = await discoverAuth(SERVER, null, ctx);
  const clientId = await registerClient(server, REDIRECT, ctx);
  const secrets = newSecrets();
  const back = new URL(fake.approve(await authorizeUrl(server, { clientId, redirectUri: REDIRECT, secrets }), "allow"));
  const code = back.searchParams.get("code")!;
  return { fake, ctx, server, clientId, secrets, code, back };
}

test("the code is redeemed with the verifier, the same redirect URI and the resource", async () => {
  const { fake, ctx, server, clientId, secrets, code, back } = await signedIn();
  expect(back.searchParams.get("state")).toBe(secrets.state);
  const tokens = await exchangeCode(server, { code, verifier: secrets.verifier, clientId, redirectUri: REDIRECT }, ctx, NOW);
  expect(tokens).toEqual({ access: "fake-access-1", refresh: "fake-refresh-1", expiresAt: NOW + 3600_000, scopes: ["default"], workspace: "Fake Workspace" });
  const form = fake.log.at(-1)!.fields;
  expect(form).toEqual({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: secrets.verifier, resource: SERVER });
});

test("a wrong verifier or a used code is refused, never 'ended', and the server's words stay out", async () => {
  const { ctx, server, clientId, secrets, code } = await signedIn();
  const wrong = refusal(exchangeCode(server, { code, verifier: newSecrets().verifier, clientId, redirectUri: REDIRECT }, ctx, NOW));
  expect(await wrong).toEqual({ message: "Fake's sign-in server refused desk (invalid_grant).", outcome: "refused" });
  const again = refusal(exchangeCode(server, { code, verifier: secrets.verifier, clientId, redirectUri: REDIRECT }, ctx, NOW));
  expect((await again).outcome).toBe("refused");
});

test("a refresh sends resource, keeps the rotated token, and a replayed one ends the sign-in", async () => {
  const { fake, ctx, server, clientId, secrets, code } = await signedIn();
  await exchangeCode(server, { code, verifier: secrets.verifier, clientId, redirectUri: REDIRECT }, ctx, NOW);
  const next = await refreshTokens(server, { refreshToken: "fake-refresh-1", clientId }, ctx, NOW);
  expect([next.access, next.refresh]).toEqual(["fake-access-2", "fake-refresh-2"]);
  expect(fake.log.at(-1)!.fields).toEqual({ grant_type: "refresh_token", refresh_token: "fake-refresh-1", client_id: clientId, resource: SERVER });
  const replay = await refusal(refreshTokens(server, { refreshToken: "fake-refresh-1", clientId }, ctx, NOW));
  expect(replay).toEqual({ message: "The Fake sign-in has ended. Reconnect Fake in Settings, Connectors.", outcome: "ended" });
  expect(fake.control.grantRevoked).toBe(true);
});

test("a refresh that doesn't rotate keeps the token used; a 5xx is worth retrying", async () => {
  const { fake, ctx, server, clientId, secrets, code } = await signedIn();
  await exchangeCode(server, { code, verifier: secrets.verifier, clientId, redirectUri: REDIRECT }, ctx, NOW);
  fake.control.rotate = false;
  expect((await refreshTokens(server, { refreshToken: "fake-refresh-1", clientId }, ctx, NOW)).refresh).toBe("fake-refresh-1");
  fake.routes["POST /token"] = () => Response.json({ error: "temporarily_unavailable" }, { status: 503 });
  expect((await refusal(refreshTokens(server, { refreshToken: "fake-refresh-1", clientId }, ctx, NOW))).outcome).toBe("retry");
});

test("token answers are bounded: no refresh or lifetime is allowed, a long one is cut, a non-bearer refused", async () => {
  const { fake, ctx } = setup();
  const answers: unknown[] = [{ access_token: "a", token_type: "Bearer" }, { access_token: "a", token_type: "bearer", expires_in: 1e12 }, { access_token: "a", token_type: "mac" }];
  fake.routes["POST /token"] = () => Response.json(answers.shift());
  const bare = await refreshTokens(FOUND, { refreshToken: "r", clientId: "c" }, ctx, NOW);
  expect(bare).toEqual({ access: "a", refresh: "r", expiresAt: null, scopes: null, workspace: null });
  expect((await refreshTokens(FOUND, { refreshToken: "r", clientId: "c" }, ctx, NOW)).expiresAt).toBe(NOW + 30 * 24 * 3600_000);
  expect((await refusal(refreshTokens(FOUND, { refreshToken: "r", clientId: "c" }, ctx, NOW))).message).toBe("Fake's sign-in server sent tokens desk can't read.");
});

test("revoking is confirmed by a 200, retried once on a 5xx, and unconfirmed otherwise", async () => {
  const { fake, ctx } = setup();
  const server = { ...FOUND, revocation: `${FAKE_ORIGIN}/revoke` };
  const args = { refreshToken: "fake-refresh-9", clientId: "c" };
  expect(await revokeToken(server, args, ctx)).toBe(true);
  expect(fake.log.at(-1)!.fields).toEqual({ token: "fake-refresh-9", token_type_hint: "refresh_token", client_id: "c" });
  const statuses = [503, 200, 503, 503, 400];
  fake.routes["POST /revoke"] = () => new Response(null, { status: statuses.shift() });
  expect([await revokeToken(server, args, ctx), await revokeToken(server, args, ctx), await revokeToken(server, args, ctx)]).toEqual([true, false, false]);
  expect(statuses).toEqual([]);
  expect(await revokeToken(FOUND, args, ctx)).toBe(false);
});
