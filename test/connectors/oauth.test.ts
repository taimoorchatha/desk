import { expect, test } from "bun:test";
import { type AuthContext, ConnectorAuthError, discoverAuth, readChallenge } from "../../src/connectors/oauth.ts";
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
