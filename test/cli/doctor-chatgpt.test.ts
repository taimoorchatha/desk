// doctor's one ChatGPT line: read from credentials.json, never refreshing,
// and never printing a token, an email or a client id.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkChatGpt, checkEndpoints } from "../../src/cli/doctor.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { fakeApi, useFakeHome } from "../llm/fake-api.ts";

let fake: ReturnType<typeof useFakeHome>;
beforeEach(() => {
  fake = useFakeHome();
});
afterEach(() => fake.restore());

const NOW = Date.parse("2026-12-18T12:00:00Z");
const chatgptEndpoint = { id: "chatgpt", name: "ChatGPT", kind: "chatgpt", baseUrl: "https://api.openai.com/v1" };
const access = "access-secret-1234";

function connection(endpoints: object[] = [chatgptEndpoint]) {
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ endpoints }));
  return createConnection({ home: fake.home, env: {}, forceFake: false, fetch: fakeApi().fetch });
}

function saveSignIn(tokens: object | undefined, issuer = "https://auth.openai.com") {
  const entry = { issuer, hostId: "urn:uuid:h", clientId: "oaiapp_secret", account: { sub: "s", email: "me@example.com" }, tokens };
  writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ chatgpt: entry }));
}
const tokensExpiringIn = (minutes: number, scopes = ["chatgpt.tokens.use.direct"]) => ({ access, refresh: "refresh-secret-1234", id: null, expiresAt: new Date(NOW + minutes * 60_000).toISOString(), scopes, earliestRefreshAt: null });

// Answers the model list as the ChatGPT route does, and records what it was sent.
function modelList(status = 200) {
  const seen: { url: string; authorization: string | null }[] = [];
  const fetchIt = async (url: string, init: RequestInit) => {
    seen.push({ url, authorization: new Headers(init.headers).get("authorization") });
    return Response.json({ models: [{ slug: "a", visibility: "list" }, { slug: "b", visibility: "list" }, { slug: "c", visibility: "hide" }] }, { status });
  };
  return { fetchIt: fetchIt as any, seen };
}

test("with no ChatGPT endpoint added, it is not set up", async () => {
  expect(await checkChatGpt(connection([]), fake.home)).toEqual({ name: "ChatGPT", ok: true, detail: "not set up" });
});

test("signed in with a live token, it lists the models with that token and says when it renews", async () => {
  saveSignIn(tokensExpiringIn(42));
  const list = modelList();
  const check = await checkChatGpt(connection(), fake.home, list.fetchIt, NOW);
  expect(check).toEqual({ name: "ChatGPT", ok: true, detail: "signed in, plan use allowed, 2 models, token renews in 42 min" });
  expect(list.seen).toEqual([{ url: "https://api.openai.com/v1/models", authorization: `Bearer ${access}` }]);
});

test("an expired token is not used or refreshed, and the file is left as it was", async () => {
  saveSignIn(tokensExpiringIn(-5));
  const before = readFileSync(join(fake.home, "credentials.json"), "utf8");
  const list = modelList();
  const check = await checkChatGpt(connection(), fake.home, list.fetchIt, NOW);
  expect(check).toMatchObject({ ok: true, detail: "signed in, plan use allowed; desk renews the token when it runs" });
  expect(list.seen).toEqual([]);
  expect(readFileSync(join(fake.home, "credentials.json"), "utf8")).toBe(before);
});

test("plan use not allowed, an ended sign-in and another issuer's sign-in each fail with a fix", async () => {
  saveSignIn(tokensExpiringIn(42, ["openid"]));
  expect(await checkChatGpt(connection(), fake.home, modelList().fetchIt, NOW)).toMatchObject({ ok: false, detail: "signed in, but plan use wasn't allowed" });
  saveSignIn(undefined);
  expect(await checkChatGpt(connection(), fake.home, modelList().fetchIt, NOW)).toMatchObject({ ok: false, detail: "the sign-in has ended", fix: expect.stringContaining("Settings") });
  saveSignIn(tokensExpiringIn(42), "http://127.0.0.1:9999");
  const list = modelList();
  expect(await checkChatGpt(connection(), fake.home, list.fetchIt, NOW)).toMatchObject({ ok: false, detail: "the sign-in has ended" });
  expect(list.seen).toEqual([]);
});

test("a refused model list fails, and nothing secret is printed in any line", async () => {
  saveSignIn(tokensExpiringIn(42));
  const refused = await checkChatGpt(connection(), fake.home, modelList(401).fetchIt, NOW);
  expect(refused).toMatchObject({ ok: false, detail: "signed in, but ChatGPT answered 401 to the model list" });
  const down = await checkChatGpt(connection(), fake.home, (async () => Promise.reject(new Error(`boom ${access}`))) as any, NOW);
  expect(down).toMatchObject({ ok: true, detail: expect.stringContaining("the model list couldn't be read just now") });
  expect(JSON.stringify([refused, down])).not.toMatch(/secret|me@example|oaiapp/);
});

test("the generic endpoint check leaves ChatGPT to its own line", async () => {
  expect(await checkEndpoints(connection())).toEqual([]);
});

test("on the dev fake, the line says Test server, reads the fake's sign-in and lists models only at the fake's address", async () => {
  const server = { issuer: "http://127.0.0.1:4331", address: "http://127.0.0.1:4331/backend-api" };
  saveSignIn(tokensExpiringIn(42), server.issuer);
  const list = modelList();
  const check = await checkChatGpt(connection(), fake.home, list.fetchIt, NOW, server);
  expect(check).toEqual({ name: "ChatGPT (Test server)", ok: true, detail: "signed in, plan use allowed, 2 models, token renews in 42 min" });
  expect(list.seen.map((call) => call.url)).toEqual(["http://127.0.0.1:4331/backend-api/models"]);
});

test("doctor reads the dev fake's issuer and address from a connection made under DESK_CHATGPT_FAKE", async () => {
  const fakeOrigin = "http://127.0.0.1:4331";
  connection();
  const onFake = createConnection({ home: fake.home, env: { DESK_DEV: "1", DESK_CHATGPT_FAKE: fakeOrigin }, forceFake: false, fetch: fakeApi().fetch });
  saveSignIn(tokensExpiringIn(42), fakeOrigin);
  const list = modelList();
  const check = await checkChatGpt(onFake, fake.home, list.fetchIt, NOW);
  expect(check).toMatchObject({ name: "ChatGPT (Test server)", ok: true });
  expect(list.seen.map((call) => call.url)).toEqual([`${fakeOrigin}/v1/models`]);
});
