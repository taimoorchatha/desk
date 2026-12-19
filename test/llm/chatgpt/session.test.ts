import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyIdToken } from "../../../src/llm/chatgpt/id-token.ts";
import { authorizeUrl, discover, exchangeCode, ISSUER, newSecrets, redirectUriFor } from "../../../src/llm/chatgpt/oauth.ts";
import { createChatGptSession, NO_PLAN_USE, SIGN_IN_AGAIN, UNCONFIRMED_SIGN_OUT } from "../../../src/llm/chatgpt/session.ts";
import { useFakeHome } from "../fake-api.ts";
import { createFakeOAuth, FAKE_ACCOUNT, FAKE_CLIENT_ID } from "./fake-oauth.ts";

let home: ReturnType<typeof useFakeHome>;
beforeEach(() => {
  home = useFakeHome();
});
afterEach(() => {
  home.restore();
});

type Session = ReturnType<typeof createChatGptSession>;
const saved = () => JSON.parse(readFileSync(join(home.home, "credentials.json"), "utf8"));

// What SWD's routes will do: the authorize URL, the owner's choice at the fake,
// the client id saved first, the exchange, the ID token check, then the save.
async function signIn(session: Session, fake: ReturnType<typeof createFakeOAuth>, choice: "allow" | "no-plan" = "allow") {
  const discovery = await discover(ISSUER, fake.fetch);
  const { hostId, clientId, loginHint } = session.registration();
  const secrets = newSecrets();
  const redirectUri = redirectUriFor(4142);
  const url = await authorizeUrl(discovery, { redirectUri, hostId, secrets, clientId, loginHint: loginHint ?? undefined });
  const callback = new URL(fake.approve(url, choice)).searchParams;
  const issued = clientId ?? callback.get("client_id")!;
  session.saveClientId(issued);
  const tokens = await exchangeCode(discovery, fake.fetch, { code: callback.get("code")!, redirectUri, clientId: issued, verifier: secrets.verifier }, Date.now());
  const account = await verifyIdToken(tokens.id!, discovery, fake.fetch, { clientId: issued, nonce: secrets.nonce, now: Date.now() });
  session.saveSignIn(account, tokens);
  return tokens;
}

function newSession(fake = createFakeOAuth(), now?: () => number) {
  return { fake, session: createChatGptSession({ home: home.home, issuer: ISSUER, fetch: fake.fetch, now }) };
}

test("a first sign-in is saved owner-only beside the other entries", async () => {
  writeFileSync(join(home.home, "credentials.json"), JSON.stringify({ anthropic: { apiKey: "sk-ant" }, keys: { "https://x.example/v1": { apiKey: "k" } } }));
  const { fake, session } = newSession();
  expect(session.status()).toEqual({ signedIn: false, email: null, planUse: false, error: null });
  const tokens = await signIn(session, fake);
  expect(statSync(join(home.home, "credentials.json")).mode & 0o777).toBe(0o600);
  const file = saved();
  expect(file.anthropic).toEqual({ apiKey: "sk-ant" });
  expect(file.keys).toEqual({ "https://x.example/v1": { apiKey: "k" } });
  expect(file.chatgpt).toMatchObject({ issuer: ISSUER, clientId: FAKE_CLIENT_ID, account: FAKE_ACCOUNT, tokens: { access: tokens.access, refresh: tokens.refresh } });
  expect(file.chatgpt.hostId).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(session.status()).toEqual({ signedIn: true, email: FAKE_ACCOUNT.email, planUse: true, error: null });
});

test("a later sign-in reuses the client id and host id, and hints the email", async () => {
  const { fake, session } = newSession();
  const hostId = session.hostId();
  expect(session.hostId()).toBe(hostId);
  await signIn(session, fake);
  expect(session.registration()).toEqual({ hostId, clientId: FAKE_CLIENT_ID, loginHint: FAKE_ACCOUNT.email });
  await signIn(session, fake);
  const asked = fake.log.filter((entry) => entry.path === "/api/accounts/authorize");
  expect(asked.map((entry) => [entry.client_id, entry.agent_name_hint, entry.login_hint, entry.ext_agent_host_id])).toEqual([
    ["dynamic_agent_client", "desk", undefined, hostId],
    [FAKE_CLIENT_ID, undefined, FAKE_ACCOUNT.email, hostId],
  ]);
});

test("a sign-in without plan use is signed in with plan use off", async () => {
  const { fake, session } = newSession();
  await signIn(session, fake, "no-plan");
  expect(session.status()).toMatchObject({ signedIn: true, planUse: false });
});

test("another account can't take over the saved client", async () => {
  const { fake, session } = newSession();
  const tokens = await signIn(session, fake);
  expect(() => session.saveSignIn({ sub: "someone-else", email: null }, tokens)).toThrow("different ChatGPT account");
});

test("a sign-in under another issuer counts as signed out, and the host id stays", async () => {
  const { fake, session } = newSession();
  await signIn(session, fake);
  const hostId = session.hostId();
  const devFake = createChatGptSession({ home: home.home, issuer: "http://127.0.0.1:9999", fetch: fake.fetch });
  expect(devFake.status().signedIn).toBe(false);
  expect(devFake.registration()).toEqual({ hostId, clientId: null, loginHint: null });
});

// A session whose clock the test moves; the fake's tokens last an hour.
async function signedInAt(fake = createFakeOAuth()) {
  const clock = { offset: 0 };
  const { session } = newSession(fake, () => Date.now() + clock.offset);
  const tokens = await signIn(session, fake);
  const refreshes = () => fake.log.filter((entry) => entry.grant_type === "refresh_token").map((entry) => entry.refresh_token);
  return { fake, session, tokens, clock, refreshes };
}
const NEAR_EXPIRY = 3_600_000 - 30_000;

test("a fresh token is used as it is; one near expiry waits for one refresh, however many ask", async () => {
  const { session, tokens, clock, refreshes } = await signedInAt();
  expect(await session.accessToken()).toBe(tokens.access);
  clock.offset += NEAR_EXPIRY;
  const [first, second] = await Promise.all([session.accessToken(), session.accessToken()]);
  expect(first).toBe(second);
  expect(first).not.toBe(tokens.access);
  expect(refreshes()).toEqual(["1"]);
  // The refresh left out the scopes and the ID token; the ones from the sign-in stay.
  expect(saved().chatgpt.tokens).toMatchObject({ access: first, scopes: tokens.scopes, id: tokens.id });
  clock.offset += NEAR_EXPIRY;
  await session.accessToken();
  expect(refreshes()).toEqual(["1", "2"]);
});

test("the rotated refresh token is saved before the new access token is used", async () => {
  const { session, clock } = await signedInAt();
  clock.offset += NEAR_EXPIRY;
  chmodSync(home.home, 0o500);
  try {
    await expect(session.accessToken()).rejects.toThrow();
  } finally {
    chmodSync(home.home, 0o700);
  }
});

test("an ended sign-in loses its tokens and keeps the host id and client id", async () => {
  const { fake, session, clock } = await signedInAt();
  const before = saved().chatgpt;
  fake.control.refuseRefresh = true;
  clock.offset += NEAR_EXPIRY;
  await expect(session.accessToken()).rejects.toMatchObject({ outcome: "ended" });
  expect(saved().chatgpt).toEqual({ issuer: ISSUER, hostId: before.hostId, clientId: FAKE_CLIENT_ID, account: FAKE_ACCOUNT });
  expect(session.status()).toEqual({ signedIn: false, email: null, planUse: false, error: SIGN_IN_AGAIN });
  await expect(session.accessToken()).rejects.toMatchObject({ outcome: "ended", message: SIGN_IN_AGAIN });
});

// OpenAI's own kit reads a refresh error's code from each of these shapes.
test("a refresh error in a nested shape ends the sign-in too", async () => {
  const bodies = [{ error: { code: "refresh_token_expired" } }, { detail: { code: "refresh_token_reused" } }, { code: "invalid_grant" }];
  for (const body of bodies) {
    const fake = createFakeOAuth();
    const realFetch = fake.fetch;
    let isRefusing = false;
    fake.fetch = async (url, init) => (isRefusing && url.endsWith("/oauth/token") ? Response.json(body, { status: 401 }) : realFetch(url, init));
    const { session, clock } = await signedInAt(fake);
    const before = saved().chatgpt;
    isRefusing = true;
    clock.offset += NEAR_EXPIRY;
    await expect(session.accessToken()).rejects.toMatchObject({ outcome: "ended" });
    expect(saved().chatgpt).toEqual({ issuer: ISSUER, hostId: before.hostId, clientId: FAKE_CLIENT_ID, account: FAKE_ACCOUNT });
    expect(session.status().error).toBe(SIGN_IN_AGAIN);
  }
});

// SWD's callback may save a sign-in while the timer's refresh is out; the
// refresh's answer, rotated or ended, belongs to the older sign-in.
test("a sign-in saved during a refresh outlives it, whether the refresh rotates or ends", async () => {
  for (const isEnding of [false, true]) {
    const fake = createFakeOAuth();
    const realFetch = fake.fetch;
    let isHolding = true;
    let release: (() => void) | null = null;
    fake.fetch = async (url, init) => {
      const isRefresh = String(init.body).includes("grant_type=refresh_token");
      if (isHolding && isRefresh) await new Promise<void>((resolve) => (release = resolve));
      return realFetch(url, init);
    };
    const { session } = newSession(fake);
    await signIn(session, fake, "no-plan");
    fake.control.refuseRefresh = isEnding;
    const inFlight = session.refresh().catch(() => "ended");
    while (!release) await Bun.sleep(1);
    isHolding = false;
    const granted = await signIn(session, fake);
    (release as () => void)();
    expect(await inFlight).toBe(isEnding ? "ended" : granted.access);
    session.stop();
    expect(saved().chatgpt.tokens.access).toBe(granted.access);
    expect(session.status()).toEqual({ signedIn: true, email: FAKE_ACCOUNT.email, planUse: true, error: null });
  }
});

test("a network error or a 5xx keeps the tokens to try again later", async () => {
  const { fake, session, clock } = await signedInAt();
  const before = saved().chatgpt.tokens;
  clock.offset += NEAR_EXPIRY;
  fake.control.down = true;
  await expect(session.accessToken()).rejects.toMatchObject({ outcome: "retry" });
  fake.control.down = false;
  fake.control.failNext.push(503);
  await expect(session.accessToken()).rejects.toMatchObject({ outcome: "retry" });
  expect(saved().chatgpt.tokens).toEqual(before);
  expect(session.status().signedIn).toBe(true);
  expect(await session.accessToken()).not.toBe(before.access);
});

test("without plan use no token is handed out", async () => {
  const { fake, session } = newSession();
  await signIn(session, fake, "no-plan");
  await expect(session.accessToken()).rejects.toMatchObject({ outcome: "refused", message: NO_PLAN_USE });
});

const RENEW_SOON = 3_600_000 - 5 * 60_000 - 20;

test("the timer renews 5 minutes before expiry, and not before the server's earliest time", async () => {
  const { session, clock, refreshes } = await signedInAt();
  clock.offset += RENEW_SOON;
  session.start();
  await Bun.sleep(150);
  expect(refreshes()).toEqual(["1"]);
  session.stop();

  const fake = createFakeOAuth();
  fake.control.earliestRefreshAt = (Date.now() + 3_599_000) / 1000;
  const later = await signedInAt(fake);
  later.clock.offset += RENEW_SOON;
  later.session.start();
  await Bun.sleep(150);
  expect(later.refreshes()).toEqual([]);
  later.session.stop();
});

// Past about 24.8 days setTimeout fires at once, which spun the timer.
test("a 30-day token arms one timer, within setTimeout's range", async () => {
  const delays: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, ms: number) => (delays.push(ms), realSetTimeout(run, ms))) as typeof setTimeout;
  try {
    const fake = createFakeOAuth();
    fake.control.accessSeconds = 30 * 24 * 3600;
    const { session, refreshes } = await signedInAt(fake);
    await Bun.sleep(50);
    session.stop();
    expect(delays).toEqual([2 ** 31 - 1]);
    expect(refreshes()).toEqual([]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("an earliest time beyond any date still saves the rotated refresh token", async () => {
  const { fake, session, clock, refreshes } = await signedInAt();
  fake.control.earliestRefreshAt = Date.now() * 1000;
  clock.offset += NEAR_EXPIRY;
  const access = await session.accessToken();
  expect(saved().chatgpt.tokens).toMatchObject({ access, earliestRefreshAt: null });
  clock.offset += NEAR_EXPIRY;
  await session.accessToken();
  expect(refreshes()).toEqual(["1", "2"]);
  session.stop();
});

test("sign-out revokes the newest refresh token and keeps the host id, client id and account", async () => {
  const { fake, session, clock } = await signedInAt();
  const before = saved().chatgpt;
  clock.offset += NEAR_EXPIRY;
  const inFlight = session.accessToken();
  expect(await session.signOut()).toEqual({ confirmed: true });
  await inFlight;
  expect(fake.log.at(-1)).toMatchObject({ path: "/api/accounts/oauth/revoke", token: "2" });
  expect(saved().chatgpt).toEqual({ issuer: ISSUER, hostId: before.hostId, clientId: FAKE_CLIENT_ID, account: FAKE_ACCOUNT });
  expect(session.status()).toEqual({ signedIn: false, email: null, planUse: false, error: null });
  await expect(session.accessToken()).rejects.toMatchObject({ outcome: "ended" });
});

test("an unconfirmed sign-out still clears the tokens here, and says so", async () => {
  const { fake, session } = await signedInAt();
  fake.control.failNext.push(500, 500);
  expect(await session.signOut()).toEqual({ confirmed: false });
  expect(saved().chatgpt.tokens).toBeUndefined();
  expect(session.status()).toMatchObject({ signedIn: false, error: UNCONFIRMED_SIGN_OUT });
});

// Everything desk could print or show over a whole sign-in's life, grepped
// for every token the fake issued: none may appear.
test("no token reaches a log line, an error message or the status", async () => {
  const captured: string[] = [];
  const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  const capture = (...args: unknown[]) => void captured.push(args.map(String).join(" "));
  Object.assign(console, { log: capture, info: capture, warn: capture, error: capture, debug: capture });
  process.stdout.write = ((chunk: unknown) => (captured.push(String(chunk)), true)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => (captured.push(String(chunk)), true)) as typeof process.stderr.write;
  const { fake, session, clock } = await signedInAt();
  // A request's own token is its answer; only what fails or is shown is kept.
  const note = async (attempt: Promise<unknown>) => captured.push(await attempt.then(() => "", (err) => err.message), JSON.stringify(session.status()));
  try {
    clock.offset += NEAR_EXPIRY;
    await note(session.accessToken());
    clock.offset += NEAR_EXPIRY;
    fake.control.failNext.push(503);
    await note(session.accessToken());
    fake.control.refuseRefresh = true;
    await note(session.accessToken());
    fake.control.refuseRefresh = false;
    await signIn(session, fake);
    fake.control.failNext.push(500, 500);
    await note(session.signOut());
  } finally {
    Object.assign(console, originals);
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  const seen = `${captured.join("\n")}\n${JSON.stringify(fake.log)}`;
  expect(fake.issued.length).toBeGreaterThan(6);
  for (const token of fake.issued) expect(seen.includes(token)).toBe(false);
  expect(seen).toContain(SIGN_IN_AGAIN);
});
