// The connection holds the ChatGPT session (docs/spec/chatgpt.md, decisions 5,
// 6 and 10): the token goes only to the chatgpt kind and a key never does, the
// status says what Settings may know, and the timer runs once desk connects.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ISSUER } from "../../../src/llm/chatgpt/oauth.ts";
import { createChatGptSession, SIGN_IN_AGAIN } from "../../../src/llm/chatgpt/session.ts";
import { createConnection } from "../../../src/llm/connection.ts";
import { CHATGPT_ADDRESS, type Endpoint } from "../../../src/llm/endpoints.ts";
import { useFakeHome } from "../fake-api.ts";
import { createFakeOAuth, FAKE_ACCOUNT, signInThrough } from "./fake-oauth.ts";

const OPENAI = "https://api.openai.com/v1";
const chatgpt: Endpoint = { id: "chatgpt", name: "ChatGPT", kind: "chatgpt", baseUrl: OPENAI };
const openai: Endpoint = { id: "openai", name: "OpenAI", kind: "openai", baseUrl: OPENAI };
const DEV_FAKE = "http://127.0.0.1:9931";

let home: ReturnType<typeof useFakeHome>;
let fake: ReturnType<typeof createFakeOAuth>;
beforeEach(() => {
  home = useFakeHome();
  fake = createFakeOAuth();
  writeFileSync(join(home.home, "settings.json"), JSON.stringify({ endpoints: [chatgpt, openai] }));
  writeFileSync(join(home.home, "credentials.json"), JSON.stringify({ keys: { [OPENAI]: { apiKey: "sk-saved-DEMO" } } }), { mode: 0o600 });
});
afterEach(() => home.restore());

// Anthropic's model check is refused; every other call goes to the fake sign-in server.
const routed = (async (url: string, init: RequestInit) => (url.includes("anthropic") ? new Response("", { status: 401 }) : fake.fetch(url, init))) as any;
const connect = (env: Record<string, string> = {}, forceFake = false) => createConnection({ home: home.home, env: { OPENAI_API_KEY: "sk-env-DEMO", ...env }, forceFake, fetch: routed });
const signIn = (issuer?: string) => signInThrough(createChatGptSession({ home: home.home, issuer: issuer ?? ISSUER, fetch: fake.fetch }), fake, issuer);
const refreshes = () => fake.log.filter((entry) => entry.grant_type === "refresh_token").length;

test("the chatgpt kind gets only the sign-in's token, and every other kind only its key", async () => {
  const c = connect();
  await expect(c.credentialFor(chatgpt)).rejects.toMatchObject({ message: SIGN_IN_AGAIN, retryable: false });
  expect(c.status().chatgpt).toEqual({ signedIn: false, email: null, planUse: false, error: null, testServer: false });
  expect(c.status().endpoints[0]).toMatchObject({ hasKey: false, keySource: "signin" });

  const tokens = await signIn();

  expect(await c.credentialFor(chatgpt)).toBe(tokens.access);
  expect(await c.credentialFor(openai)).toBe("sk-saved-DEMO");
  expect(c.status().chatgpt).toEqual({ signedIn: true, email: FAKE_ACCOUNT.email, planUse: true, error: null, testServer: false });
  expect(c.status().endpoints[0]).toMatchObject({ hasKey: true, keySource: "signin" });
  expect(JSON.stringify(c.status())).not.toContain(tokens.access);
});

test("DESK_CHATGPT_FAKE is honoured only in dev mode, and each issuer's sign-in stays its own", async () => {
  fake = createFakeOAuth(DEV_FAKE);
  await signIn(DEV_FAKE);

  expect(connect({ DESK_CHATGPT_FAKE: DEV_FAKE }).status().chatgpt.signedIn).toBe(false);
  expect(connect({ DESK_CHATGPT_FAKE: DEV_FAKE, DESK_DEV: "1" }).status().chatgpt.signedIn).toBe(true);
  expect(connect({ DESK_CHATGPT_FAKE: "https://elsewhere.example", DESK_DEV: "1" }).status().chatgpt.signedIn).toBe(false);
  expect(connect({ DESK_CHATGPT_FAKE: DEV_FAKE, DESK_DEV: "1" }).chatgpt.issuer).toBe(DEV_FAKE);
});

test("on the dev fake, status says Test server and the API address is the fake's", () => {
  const onFake = connect({ DESK_CHATGPT_FAKE: DEV_FAKE, DESK_DEV: "1" });
  expect(onFake.status().chatgpt.testServer).toBe(true);
  expect(onFake.chatgpt.address).toBe(`${DEV_FAKE}/v1`);

  const onOpenAi = connect({});
  expect(onOpenAi.status().chatgpt.testServer).toBe(false);
  expect(onOpenAi.chatgpt.address).toBe(CHATGPT_ADDRESS);
});

test("connecting starts the renewal timer, and stop stops it", async () => {
  fake.control.accessSeconds = 60;
  const tokens = await signIn();
  const stopped = connect();
  void stopped.connect();
  stopped.stop();
  await Bun.sleep(30);
  expect(refreshes()).toBe(0);

  const c = connect();
  await c.connect();
  for (let waited = 0; refreshes() === 0 && waited < 2000; waited += 10) await Bun.sleep(10);
  c.stop();
  expect(refreshes()).toBe(1);
  expect(JSON.parse(readFileSync(join(home.home, "credentials.json"), "utf8")).chatgpt.tokens.refresh).not.toBe(tokens.refresh);
});

test("under DESK_LLM=fake the timer never starts", async () => {
  fake.control.accessSeconds = 60;
  await signIn();
  const c = connect({}, true);
  await c.connect();
  await Bun.sleep(30);
  expect(refreshes()).toBe(0);
});

test("a ChatGPT chat may run in the background only once the owner turns the switch on", () => {
  const c = connect();
  const refusal = c.llm.backgroundRefusal!("chatgpt", "peer");
  expect(refusal).toBe(`Not run for another chat's message: "Let ChatGPT chats run in the background" is off in Settings, so it runs only on your own message. Send one to go on.`);
  expect(c.llm.backgroundRefusal!("chatgpt", "resume")).toStartWith("Not resumed after desk restarted:");
  expect(c.llm.backgroundRefusal!("openai", "yolo")).toBeNull();
  expect(c.llm.backgroundRefusal!("anthropic", "yolo")).toBeNull();

  writeFileSync(join(home.home, "settings.json"), JSON.stringify({ endpoints: [chatgpt, openai], chatgpt: { background: true } }));
  expect(c.llm.backgroundRefusal!("chatgpt", "yolo")).toBeNull();
  writeFileSync(join(home.home, "settings.json"), JSON.stringify({ endpoints: [chatgpt, openai], chatgpt: { background: false } }));
  expect(c.llm.backgroundRefusal!("chatgpt", "yolo")).toStartWith("YOLO's next step didn't run:");
});
