import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "../../src/llm/connection.ts";
import type { LlmRequest } from "../../src/types.ts";
import { ENV_KEY, fakeApi, GOOD_KEY, useFakeHome } from "./fake-api.ts";

let fake: ReturnType<typeof useFakeHome>;

beforeEach(() => {
  fake = useFakeHome();
});

afterEach(() => {
  fake.restore();
});

function connection(env: Record<string, string> = {}) {
  const api = fakeApi();
  return { api, connection: createConnection({ home: fake.home, env, forceFake: false, fetch: api.fetch }) };
}

function saveKeyFile(apiKey: string) {
  writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ anthropic: { apiKey } }));
}

test("with no key anywhere and no ant profile, desk runs the fake", async () => {
  const { connection: c } = connection();
  await c.connect();
  expect(c.status()).toEqual({ llm: "fake", provider: null, keySource: null });
  expect((await c.llm.listModels())[0]!.id).toBe("fake");
});

test("DESK_LLM=fake runs the canned fake without asking the API", async () => {
  const api = fakeApi();
  const c = createConnection({ home: fake.home, env: { ANTHROPIC_API_KEY: ENV_KEY }, forceFake: true, fetch: api.fetch });
  expect(await c.connect()).toBe("DESK_LLM=fake");
  expect(c.status()).toEqual({ llm: "fake", provider: null, keySource: null });
  expect(api.keysSeen).toEqual([]);
  const request: LlmRequest = { model: "m", effort: "medium", system: "s", messages: [], tools: [], maxTokens: 10 };
  const result = await c.llm.stream(request, () => {}, new AbortController().signal);
  expect(result.content[0]).toMatchObject({ type: "text" });
});

test("ANTHROPIC_API_KEY comes before the saved key", async () => {
  saveKeyFile(GOOD_KEY);
  const { api, connection: c } = connection({ ANTHROPIC_API_KEY: ENV_KEY });
  await c.connect();
  expect(c.status()).toEqual({ llm: "anthropic", provider: "anthropic", keySource: "env" });
  expect(api.keysSeen).toEqual([ENV_KEY]);
});

test("the saved key comes before the ant profile", async () => {
  saveKeyFile(GOOD_KEY);
  const { api, connection: c } = connection();
  await c.connect();
  expect(c.status()).toEqual({ llm: "anthropic", provider: "anthropic", keySource: "file" });
  expect(api.keysSeen).toEqual([GOOD_KEY]);
});

test("a saved file that isn't desk's JSON is ignored", async () => {
  writeFileSync(join(fake.home, "credentials.json"), "{ not json");
  const { connection: c } = connection();
  await c.connect();
  expect(c.status().keySource).toBeNull();
});

test("a refused key gives the API's reason and changes nothing", async () => {
  const { connection: c } = connection();
  await c.connect();
  expect(await c.useKey("sk-ant-wrong")).toBe("invalid x-api-key");
  expect(c.status().llm).toBe("fake");
  expect(existsSync(join(fake.home, "credentials.json"))).toBe(false);
});

test("a working key is saved owner-only and the same model object switches to it", async () => {
  const { api, connection: c } = connection();
  await c.connect();
  const heldByTheReplyLoop = c.llm;
  expect(await c.useKey(GOOD_KEY)).toBeNull();
  expect(c.status()).toEqual({ llm: "anthropic", provider: "anthropic", keySource: "file" });

  const path = join(fake.home, "credentials.json");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ anthropic: { apiKey: GOOD_KEY } });
  expect(existsSync(`${path}.tmp`)).toBe(false);

  expect((await heldByTheReplyLoop.listModels())[0]!.id).toBe("claude-opus-5-5");
  expect(api.keysSeen.at(-1)).toBe(GOOD_KEY);
});

test("a second key replaces the first and keeps the file owner-only", async () => {
  const path = join(fake.home, "credentials.json");
  writeFileSync(path, "{}", { mode: 0o644 });
  const { connection: c } = connection();
  expect(await c.useKey(GOOD_KEY)).toBeNull();
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test("a refused ANTHROPIC_API_KEY falls through to a working saved key and is named", async () => {
  saveKeyFile(GOOD_KEY);
  const { api, connection: c } = connection({ ANTHROPIC_API_KEY: "sk-ant-stale" });
  const reason = await c.connect();
  expect(c.status()).toEqual({ llm: "anthropic", provider: "anthropic", keySource: "file" });
  expect(api.keysSeen).toEqual(["sk-ant-stale", GOOD_KEY]);
  expect(reason).toContain("ANTHROPIC_API_KEY: no working credentials");
  expect((await c.llm.listModels())[0]!.id).toBe("claude-opus-5-5");
});

test("when every source is refused, desk runs the fake and names each", async () => {
  const { connection: c } = connection({ ANTHROPIC_API_KEY: "sk-ant-stale" });
  const reason = await c.connect();
  expect(c.status()).toEqual({ llm: "fake", provider: null, keySource: null });
  expect(reason).toContain("ANTHROPIC_API_KEY: no working credentials");
  expect(reason).toContain("the ant profile: no working credentials");
});

test("forgetting the saved key deletes it and falls back to the environment, on the same model object", async () => {
  saveKeyFile(GOOD_KEY);
  const path = join(fake.home, "credentials.json");
  writeFileSync(`${path}.tmp`, "left by a crash");
  const { api, connection: c } = connection({ ANTHROPIC_AUTH_TOKEN: ENV_KEY });
  // As after the owner pasted the key, with a token also in the environment.
  expect(await c.useKey(GOOD_KEY)).toBeNull();
  const heldByTheReplyLoop = c.llm;
  await c.forgetKey();
  expect(existsSync(path)).toBe(false);
  expect(existsSync(`${path}.tmp`)).toBe(false);
  expect(c.status()).toEqual({ llm: "anthropic", provider: "anthropic", keySource: "env" });
  await heldByTheReplyLoop.listModels();
  expect(api.keysSeen.at(-1)).toBe(ENV_KEY);
});

test("forgetting the only key leaves desk on the fake", async () => {
  const { connection: c } = connection();
  expect(await c.useKey(GOOD_KEY)).toBeNull();
  const reason = await c.forgetKey();
  expect(c.status()).toEqual({ llm: "fake", provider: null, keySource: null });
  expect(reason).not.toContain("credentials.json");
  expect((await c.llm.listModels())[0]!.id).toBe("fake");
});

// A fake API that holds every call made with `slowKey` until release().
function heldApi(slowKey: string) {
  const api = fakeApi();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const fetch = async (input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const key = headers.get("authorization")?.replace(/^Bearer /, "") ?? headers.get("x-api-key");
    if (key === slowKey) await gate;
    return api.fetch(input, init);
  };
  return { fetch: fetch as any, keysSeen: api.keysSeen, release };
}

const aMoment = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a Check again still waiting when Disconnect runs can't put the deleted key back", async () => {
  saveKeyFile(GOOD_KEY);
  const api = heldApi(GOOD_KEY);
  const c = createConnection({ home: fake.home, env: {}, forceFake: false, fetch: api.fetch });
  const checkAgain = c.connect();
  await aMoment();
  const forgetting = c.forgetKey();
  await aMoment();
  api.release();
  await Promise.all([checkAgain, forgetting]);
  expect(existsSync(join(fake.home, "credentials.json"))).toBe(false);
  expect(c.status().keySource).not.toBe("file");
  api.keysSeen.length = 0;
  await c.llm.listModels();
  expect(api.keysSeen).not.toContain(GOOD_KEY);
});

test("a key pasted while Disconnect waits on the environment ends saved and in use", async () => {
  saveKeyFile(GOOD_KEY);
  const api = heldApi(ENV_KEY);
  const c = createConnection({ home: fake.home, env: { ANTHROPIC_AUTH_TOKEN: ENV_KEY }, forceFake: false, fetch: api.fetch });
  const forgetting = c.forgetKey();
  await aMoment();
  const pasting = c.useKey(GOOD_KEY);
  await aMoment();
  api.release();
  expect(await pasting).toBeNull();
  await forgetting;
  expect(existsSync(join(fake.home, "credentials.json"))).toBe(true);
  expect(c.status().keySource).toBe("file");
});
