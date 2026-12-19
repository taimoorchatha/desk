// A connector's saved connection against the fake sign-in: the file, tokens on
// demand, one refresh, rotation, invalid_grant, disconnect, a pasted bearer.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AuthContext, authorizeUrl, discoverAuth, exchangeCode, newSecrets, registerClient } from "../../src/connectors/oauth.ts";
import { createConnectorStore } from "../../src/connectors/store.ts";
import { createFakeOAuth, FAKE_ORIGIN } from "./fake-oauth.ts";

const SERVER = `${FAKE_ORIGIN}/mcp`;
const WIKI = "https://wiki.example/mcp";
const REDIRECT = "http://127.0.0.1:4199/auth/callback";
const ENDED = "The Fake sign-in has ended. Reconnect Fake in Settings, Connectors.";
const homes: string[] = [];
const stores: { stop(): void }[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function setup() {
  const home = mkdtempSync(join(tmpdir(), "desk-connector-store-"));
  homes.push(home);
  const fake = createFakeOAuth();
  const ctx: AuthContext = { name: "Fake", net: fake.net };
  const clock = { now: 1_800_000_000_000 };
  const store = createConnectorStore({ home, context: () => ctx, now: () => clock.now });
  stores.push(store);
  const file = () => JSON.parse(readFileSync(join(home, "credentials.json"), "utf8"));
  const tokenPosts = () => fake.log.filter((entry) => entry.path === "/token").length;
  return { home, fake, ctx, clock, store, file, tokenPosts };
}

// The whole Connect, as CNF's route will run it, with the client saved before the browser leaves.
// challenge: the WWW-Authenticate of the 401 that started it.
async function connect(env: ReturnType<typeof setup>, challenge: string | null = null) {
  const { fake, ctx, clock, store } = env;
  const server = await discoverAuth(SERVER, challenge, ctx);
  const clientId = await registerClient(server, REDIRECT, ctx);
  store.saveClient("fake", { resource: server.resource, issuer: server.issuer, clientId, redirectUri: REDIRECT, challenge });
  const secrets = newSecrets();
  const back = new URL(fake.approve(await authorizeUrl(server, { clientId, redirectUri: REDIRECT, secrets }), "allow"));
  const code = back.searchParams.get("code")!;
  store.saveSignIn("fake", await exchangeCode(server, { code, verifier: secrets.verifier, clientId, redirectUri: REDIRECT }, ctx, clock.now));
  return clientId;
}

async function failure(promise: Promise<unknown>): Promise<{ message: string; outcome?: string }> {
  const error = (await promise.then(() => null, (caught: unknown) => caught)) as { message: string; outcome?: string };
  return { message: error.message, outcome: error.outcome };
}

test("the entry sits beside every other one, in a 0600 file, and the status holds no secret", async () => {
  const env = setup();
  const others = { anthropic: { apiKey: "sk-keep" }, connectors: { wiki: { bearer: "wiki-token", future: 1 } }, later: true };
  writeFileSync(join(env.home, "credentials.json"), JSON.stringify(others));
  const clientId = await connect(env);
  expect(statSync(join(env.home, "credentials.json")).mode & 0o777).toBe(0o600);
  const saved = env.file();
  expect(saved.anthropic).toEqual({ apiKey: "sk-keep" });
  expect(saved.later).toBe(true);
  expect(saved.connectors.wiki).toEqual({ bearer: "wiki-token", future: 1 });
  expect(saved.connectors.fake).toEqual({
    resource: SERVER, issuer: FAKE_ORIGIN, clientId, redirectUri: REDIRECT, challenge: null, workspace: "Fake Workspace",
    tokens: { access: "fake-access-1", refresh: "fake-refresh-1", expiresAt: new Date(env.clock.now + 3600_000).toISOString(), scopes: ["default"] },
  });
  const status = env.store.status("fake");
  expect(status).toEqual({ connected: true, workspace: "Fake Workspace", expiresAt: env.clock.now + 3600_000, error: null });
  expect(env.store.status("wiki").connected).toBe(true);
  expect(JSON.stringify(status)).not.toContain(clientId);
});

test("a client id is reused only for the same issuer and redirect URI; a new issuer's drops the old tokens", async () => {
  const env = setup();
  const clientId = await connect(env);
  expect(env.store.savedClientId("fake", FAKE_ORIGIN, REDIRECT)).toBe(clientId);
  expect(env.store.savedClientId("fake", FAKE_ORIGIN, "http://127.0.0.1:5000/auth/callback")).toBeNull();
  expect(env.store.savedClientId("fake", "https://other.example", REDIRECT)).toBeNull();
  const other = { resource: SERVER, issuer: "https://other.example", clientId: "other", redirectUri: REDIRECT, challenge: null };
  env.store.saveClient("fake", other);
  expect(env.file().connectors.fake).toEqual(other);
  expect(await env.store.accessToken("fake", SERVER)).toBeNull();
});

test("a fresh token is used as it is; near expiry two callers share one refresh, and the rotation is saved", async () => {
  const env = setup();
  await connect(env);
  expect(await env.store.accessToken("fake", SERVER)).toBe("fake-access-1");
  expect(env.tokenPosts()).toBe(1);
  env.clock.now += 3600_000 - 30_000;
  const both = await Promise.all([env.store.accessToken("fake", SERVER), env.store.accessToken("fake", SERVER)]);
  expect(both).toEqual(["fake-access-2", "fake-access-2"]);
  expect(env.tokenPosts()).toBe(2);
  expect(env.fake.log.at(-1)!.fields).toMatchObject({ grant_type: "refresh_token", refresh_token: "fake-refresh-1", resource: SERVER });
  expect(env.file().connectors.fake.tokens).toMatchObject({ access: "fake-access-2", refresh: "fake-refresh-2" });
  // The next refresh sends the rotated token; the fake would revoke the grant on the old one.
  env.clock.now += 3600_000;
  expect(await env.store.accessToken("fake", SERVER)).toBe("fake-access-3");
  expect(env.fake.control.grantRevoked).toBe(false);
});

test("a token the server refused gets one refresh; asking again with it gets the new one", async () => {
  const env = setup();
  await connect(env);
  expect(await env.store.accessToken("fake", SERVER, "fake-access-1")).toBe("fake-access-2");
  expect(await env.store.accessToken("fake", SERVER, "fake-access-1")).toBe("fake-access-2");
  expect(env.tokenPosts()).toBe(2);
});

test("invalid_grant ends the sign-in: tokens gone, client id kept, the reconnect words shown", async () => {
  const env = setup();
  const clientId = await connect(env);
  env.fake.control.grantRevoked = true;
  expect(await failure(env.store.accessToken("fake", SERVER, "fake-access-1"))).toEqual({ message: ENDED, outcome: "ended" });
  expect(env.file().connectors.fake.tokens).toBeUndefined();
  expect(env.store.savedClientId("fake", FAKE_ORIGIN, REDIRECT)).toBe(clientId);
  expect(env.store.status("fake")).toMatchObject({ connected: false, error: ENDED });
  expect(await env.store.accessToken("fake", SERVER)).toBeNull();
});

test("a 5xx or a lost network keeps the tokens for the next try", async () => {
  const env = setup();
  await connect(env);
  env.fake.routes["POST /token"] = () => Response.json({ error: "temporarily_unavailable" }, { status: 503 });
  expect((await failure(env.store.accessToken("fake", SERVER, "fake-access-1"))).outcome).toBe("retry");
  expect(env.file().connectors.fake.tokens.refresh).toBe("fake-refresh-1");
  expect(env.store.status("fake").connected).toBe(true);
});

test("a refused refresh keeps the tokens and shows why in Settings, until a refresh works", async () => {
  const env = setup();
  await connect(env);
  const tokenRoute = env.fake.routes["POST /token"]!;
  env.fake.routes["POST /token"] = () => Response.json({ error: "invalid_request" }, { status: 400 });
  expect(await failure(env.store.accessToken("fake", SERVER, "fake-access-1"))).toEqual({ message: "Fake's sign-in server refused desk (invalid_request).", outcome: "refused" });
  expect(env.store.status("fake")).toMatchObject({ connected: true, error: "Fake's sign-in server refused desk (invalid_request)." });
  env.fake.routes["POST /token"] = tokenRoute;
  expect(await env.store.accessToken("fake", SERVER, "fake-access-1")).toBe("fake-access-2");
  expect(env.store.status("fake").error).toBeNull();
});

test("metadata found only where the 401's header points is found there again to refresh and revoke", async () => {
  const env = setup();
  env.fake.routes["GET /meta/resource"] = env.fake.routes["GET /.well-known/oauth-protected-resource/mcp"]!;
  delete env.fake.routes["GET /.well-known/oauth-protected-resource/mcp"];
  await connect(env, 'Bearer resource_metadata="/meta/resource"');
  expect(await env.store.accessToken("fake", SERVER, "fake-access-1")).toBe("fake-access-2");
  expect(await env.store.disconnect("fake")).toEqual({ confirmed: true });
  expect(env.fake.revoked).toEqual(["fake-refresh-2"]);
});

test("a refresh token never goes to an issuer other than the one that issued it", async () => {
  const env = setup();
  await connect(env);
  const moved = createConnectorStore({
    home: env.home,
    context: () => env.ctx,
    now: () => env.clock.now,
    discover: async (url, challenge, ctx) => ({ ...(await discoverAuth(url, challenge, ctx)), issuer: "https://elsewhere.example" }),
  });
  const error = await failure(moved.accessToken("fake", SERVER, "fake-access-1"));
  expect(error).toEqual({ message: "Fake's sign-in server has changed. Reconnect Fake in Settings, Connectors.", outcome: "refused" });
  expect(env.tokenPosts()).toBe(1);
  expect(env.file().connectors.fake.tokens.refresh).toBe("fake-refresh-1");
});

test("disconnect revokes the newest refresh token and keeps the client id; unconfirmed says so", async () => {
  const env = setup();
  const clientId = await connect(env);
  await env.store.accessToken("fake", SERVER, "fake-access-1");
  expect(await env.store.disconnect("fake")).toEqual({ confirmed: true });
  expect(env.fake.revoked).toEqual(["fake-refresh-2"]);
  expect(env.file().connectors.fake.tokens).toBeUndefined();
  expect(env.store.savedClientId("fake", FAKE_ORIGIN, REDIRECT)).toBe(clientId);
  expect(env.store.status("fake")).toEqual({ connected: false, workspace: null, expiresAt: null, error: null });

  await connect(env);
  env.fake.routes["POST /revoke"] = () => new Response(null, { status: 400 });
  expect(await env.store.disconnect("fake")).toEqual({ confirmed: false });
  expect(env.store.status("fake").error).toBe("Disconnected here, but Fake didn't confirm it. Remove desk in Fake's settings.");
  expect(env.file().connectors.fake.tokens).toBeUndefined();
});

test("a pasted bearer is sent as it is, never refreshed, and deleted on disconnect with nothing sent", async () => {
  const env = setup();
  env.store.saveBearer("wiki", WIKI, "pasted-token");
  expect(await env.store.accessToken("wiki", WIKI)).toBe("pasted-token");
  expect(await env.store.accessToken("wiki", WIKI, "pasted-token")).toBeNull();
  expect(await env.store.disconnect("wiki")).toEqual({ confirmed: true });
  expect(env.file().connectors.wiki).toEqual({ resource: WIKI });
  expect(env.fake.log).toEqual([]);
});

test("a token goes only to the URL it was issued for, never to another server under the same id", async () => {
  const env = setup();
  await connect(env);
  expect(await env.store.accessToken("fake", `${SERVER}?session=1`)).toBe("fake-access-1");
  for (const elsewhere of ["http://127.0.0.1:4371/mcp", `${FAKE_ORIGIN}/other`, "https://fake.example/mcp", "not a url"]) {
    expect(await env.store.accessToken("fake", elsewhere)).toBeNull();
    expect(await env.store.accessToken("fake", elsewhere, "fake-access-1")).toBeNull();
  }
  expect(env.tokenPosts()).toBe(1);
  env.store.saveBearer("wiki", WIKI, "pasted-token");
  expect(await env.store.accessToken("wiki", "https://wiki.example/other")).toBeNull();
  expect(await env.store.accessToken("wiki", SERVER)).toBeNull();
});

test("secret env and every secret to scrub; remove deletes the whole entry and nothing else", async () => {
  const env = setup();
  await connect(env);
  env.store.saveSecretEnv("fake", { NOTES_TOKEN: "env-secret" });
  env.store.saveSecretEnv("notes", { NOTES_TOKEN: "notes-secret" });
  expect(env.store.secretEnv("notes")).toEqual({ NOTES_TOKEN: "notes-secret" });
  expect(env.store.secrets("fake")).toEqual(["fake-access-1", "fake-refresh-1", "env-secret"]);
  await env.store.remove("fake");
  expect(env.file().connectors).toEqual({ notes: { env: { NOTES_TOKEN: "notes-secret" } } });
  expect(env.fake.revoked).toEqual(["fake-refresh-1"]);
});

test("the running desk's timer renews a token before it expires", async () => {
  const env = setup();
  const store = createConnectorStore({ home: env.home, context: () => env.ctx });
  stores.push(store);
  // 5 minutes and 50 ms: renewal is due 50 ms from now.
  env.fake.control.accessSeconds = 300.05;
  await connect({ ...env, store, clock: { now: Date.now() } });
  for (let i = 0; i < 100 && env.tokenPosts() < 2; i++) await Bun.sleep(10);
  expect(env.tokenPosts()).toBe(2);
  expect(env.file().connectors.fake.tokens.access).toBe("fake-access-2");
});
