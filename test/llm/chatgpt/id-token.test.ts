import { expect, test } from "bun:test";
import { verifyIdToken } from "../../../src/llm/chatgpt/id-token.ts";
import { discover, type Fetch, ISSUER } from "../../../src/llm/chatgpt/oauth.ts";
import { createFakeOAuth, FAKE_ACCOUNT, FAKE_CLIENT_ID, newKeyPair, signJwt } from "./fake-oauth.ts";

const fake = createFakeOAuth();
const discovery = await discover(ISSUER, fake.fetch);
const NONCE = "nonce-1";
const check = { clientId: FAKE_CLIENT_ID, nonce: NONCE, now: Date.now() };

function verify(token: string, fetch: Fetch = fake.fetch) {
  return verifyIdToken(token, discovery, fetch, check);
}

test("a good ID token names its account", async () => {
  expect(await verify(await fake.idToken({ nonce: NONCE }))).toEqual(FAKE_ACCOUNT);
  const withAzp = await fake.idToken({ nonce: NONCE, aud: [FAKE_CLIENT_ID, "other"], azp: FAKE_CLIENT_ID });
  expect(await verify(withAzp)).toEqual(FAKE_ACCOUNT);
});

test("a wrong issuer, audience, azp, nonce or expiry is refused", async () => {
  const wrongClaims = [
    { iss: "https://auth.example.com" },
    { aud: "oaiapp_other" },
    { aud: [FAKE_CLIENT_ID, "other"] },
    { azp: "oaiapp_other" },
    { nonce: "another-sign-in" },
    { nonce: undefined },
    { exp: Math.floor(Date.now() / 1000) - 1 },
    { sub: "" },
  ];
  for (const claims of wrongClaims) {
    await expect(verify(await fake.idToken({ nonce: NONCE, ...claims }))).rejects.toMatchObject({ outcome: "refused" });
  }
});

test("another algorithm, an unknown key id, another key or a changed token is refused", async () => {
  const otherAlgorithms = [{ alg: "none" }, { alg: "HS256" }, { kid: "other-key" }];
  for (const header of otherAlgorithms) {
    await expect(verify(await fake.idToken({ nonce: NONCE }, header))).rejects.toMatchObject({ outcome: "refused" });
  }
  const otherKey = (await newKeyPair()).privateKey;
  const forged = await signJwt(otherKey, { alg: "RS256", kid: "fake-key-1" }, { iss: ISSUER, aud: FAKE_CLIENT_ID, ...FAKE_ACCOUNT, nonce: NONCE, exp: 9e9 });
  await expect(verify(forged)).rejects.toMatchObject({ outcome: "refused" });

  const [header, claims, signature] = (await fake.idToken({ nonce: NONCE })).split(".");
  const changed = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(claims!, "base64url").toString()), sub: "someone-else" })).toString("base64url");
  await expect(verify(`${header}.${changed}.${signature}`)).rejects.toMatchObject({ outcome: "refused" });
  await expect(verify("not.a-token")).rejects.toMatchObject({ outcome: "refused" });
});

test("keys that can't be fetched are 'try again', not 'signed out'", async () => {
  const token = await fake.idToken({ nonce: NONCE });
  const keysDown: Fetch = async (url, init) => (url.endsWith("jwks.json") ? new Response("", { status: 503 }) : fake.fetch(url, init));
  await expect(verify(token, keysDown)).rejects.toMatchObject({ outcome: "retry" });
  const offline: Fetch = async () => {
    throw new TypeError("fetch failed");
  };
  await expect(verify(token, offline)).rejects.toMatchObject({ outcome: "retry" });
});
