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
  expect(c.status()).toMatchObject({ llm: "fake", provider: null, keySource: null });
  expect((await c.llm.listModels())[0]!.id).toBe("fake");
});

test("DESK_LLM=fake runs the canned fake without asking the API", async () => {
  const api = fakeApi();
  const c = createConnection({ home: fake.home, env: { ANTHROPIC_API_KEY: ENV_KEY }, forceFake: true, fetch: api.fetch });
  expect(await c.connect()).toBe("DESK_LLM=fake");
  expect(c.status()).toMatchObject({ llm: "fake", provider: null, keySource: null });
  expect(api.keysSeen).toEqual([]);
  const request: LlmRequest = { model: "m", effort: "medium", system: "s", messages: [], tools: [], maxTokens: 10 };
  const result = await c.llm.stream(request, () => {}, new AbortController().signal);
  expect(result.content[0]).toMatchObject({ type: "text" });
});

test("ANTHROPIC_API_KEY comes before the saved key", async () => {
  saveKeyFile(GOOD_KEY);
  const { api, connection: c } = connection({ ANTHROPIC_API_KEY: ENV_KEY });
  await c.connect();
  expect(c.status()).toMatchObject({ llm: "anthropic", provider: "anthropic", keySource: "env" });
  expect(api.keysSeen).toEqual([ENV_KEY]);
});

test("the saved key comes before the ant profile", async () => {
  saveKeyFile(GOOD_KEY);
  const { api, connection: c } = connection();
  await c.connect();
  expect(c.status()).toMatchObject({ llm: "anthropic", provider: "anthropic", keySource: "file" });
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
  expect(c.status()).toMatchObject({ llm: "anthropic", provider: "anthropic", keySource: "file" });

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
  expect(c.status()).toMatchObject({ llm: "anthropic", provider: "anthropic", keySource: "file" });
  expect(api.keysSeen).toEqual(["sk-ant-stale", GOOD_KEY]);
  expect(reason).toContain("ANTHROPIC_API_KEY: no working credentials");
  expect((await c.llm.listModels())[0]!.id).toBe("claude-opus-5-5");
});

test("when every source is refused, desk runs the fake and names each", async () => {
  const { connection: c } = connection({ ANTHROPIC_API_KEY: "sk-ant-stale" });
  const reason = await c.connect();
  expect(c.status()).toMatchObject({ llm: "fake", provider: null, keySource: null });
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
  expect(c.status()).toMatchObject({ llm: "anthropic", provider: "anthropic", keySource: "env" });
  await heldByTheReplyLoop.listModels();
  expect(api.keysSeen.at(-1)).toBe(ENV_KEY);
});

test("forgetting the only key leaves desk on the fake", async () => {
  const { connection: c } = connection();
  expect(await c.useKey(GOOD_KEY)).toBeNull();
  const reason = await c.forgetKey();
  expect(c.status()).toMatchObject({ llm: "fake", provider: null, keySource: null });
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

const OPENAI = "https://api.openai.com/v1";
const LOCAL = "http://127.0.0.1:8000/v1";
const credentialsFile = () => JSON.parse(readFileSync(join(fake.home, "credentials.json"), "utf8"));

test("saving an endpoint key keeps the Anthropic key, and saving the Anthropic key keeps the endpoint keys", async () => {
  const { connection: c } = connection();
  await c.saveEndpointKey(OPENAI, "sk-openai-1");
  expect(await c.useKey(GOOD_KEY)).toBeNull();
  await c.saveEndpointKey(LOCAL, "sk-local-1");
  expect(credentialsFile()).toEqual({
    anthropic: { apiKey: GOOD_KEY },
    keys: { [OPENAI]: { apiKey: "sk-openai-1" }, [LOCAL]: { apiKey: "sk-local-1" } },
  });
  expect(statSync(join(fake.home, "credentials.json")).mode & 0o777).toBe(0o600);
});

test("forgetting the Anthropic key leaves the endpoint keys, and forgetting one endpoint key leaves the rest", async () => {
  const { connection: c } = connection();
  await c.useKey(GOOD_KEY);
  await c.saveEndpointKey(OPENAI, "sk-openai-1");
  await c.saveEndpointKey(LOCAL, "sk-local-1");

  await c.forgetKey();
  expect(credentialsFile()).toEqual({ keys: { [OPENAI]: { apiKey: "sk-openai-1" }, [LOCAL]: { apiKey: "sk-local-1" } } });
  await c.forgetEndpointKey(OPENAI);
  expect(credentialsFile()).toEqual({ keys: { [LOCAL]: { apiKey: "sk-local-1" } } });
  expect(c.keyFor(LOCAL)?.apiKey).toBe("sk-local-1");
  expect(c.keyFor(OPENAI)).toBeUndefined();
});

test("forgetting the last key of the last provider deletes the file", async () => {
  const { connection: c } = connection();
  await c.saveEndpointKey(LOCAL, "sk-local-1");
  await c.forgetEndpointKey(LOCAL);
  expect(existsSync(join(fake.home, "credentials.json"))).toBe(false);
});

test("a key goes only to the address it was saved for", async () => {
  const { connection: c } = connection();
  await c.saveEndpointKey(OPENAI, "sk-openai-1");
  expect(c.keyFor(OPENAI)).toEqual({ apiKey: "sk-openai-1", source: "file" });
  expect(c.keyFor("https://api.openai.com/v2")).toBeUndefined();
  expect(c.keyFor("https://evil.example/v1")).toBeUndefined();
});

test("OPENAI_API_KEY is for OpenAI's own address only, and a saved key comes before it", async () => {
  const { connection: c } = connection({ OPENAI_API_KEY: "sk-openai-env" });
  expect(c.keyFor(OPENAI)).toEqual({ apiKey: "sk-openai-env", source: "env" });
  await c.saveEndpointKey(OPENAI, "sk-openai-1");
  expect(c.keyFor(OPENAI)).toEqual({ apiKey: "sk-openai-1", source: "file" });
  await c.forgetEndpointKey(OPENAI);
  expect(c.keyFor(OPENAI)?.source).toBe("env");
  expect(c.keyFor(LOCAL)).toBeUndefined();
  expect(c.keyFor("https://openrouter.ai/api/v1")).toBeUndefined();
});

test("a key pasted for OpenAI is the one used next, even with a stale OPENAI_API_KEY set", async () => {
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ endpoints: [{ id: "openai", name: "OpenAI", kind: "openai", baseUrl: OPENAI }] }));
  const sent: (string | null)[] = [];
  const fetchStub = (async (_url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization");
    sent.push(auth);
    return auth === "Bearer sk-good" ? Response.json({ data: [] }) : Response.json({ error: { message: "no" } }, { status: 401 });
  }) as any;
  const c = createConnection({ home: fake.home, env: { OPENAI_API_KEY: "sk-stale" }, forceFake: false, fetch: fetchStub });
  expect(await c.useEndpointKey("openai", "sk-good")).toBeNull();
  expect(await c.checkEndpoint("openai")).toBe("ok");
  expect(sent).toEqual(["Bearer sk-good", "Bearer sk-good"]);
  expect(c.status().endpoints[0]).toMatchObject({ hasKey: true, keySource: "file" });
});

test("a malformed keys entry doesn't hide the Anthropic key", async () => {
  writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ anthropic: { apiKey: GOOD_KEY }, keys: "nope" }));
  const { connection: c } = connection();
  await c.connect();
  expect(c.status().keySource).toBe("file");
  expect(c.keyFor(OPENAI)).toBeUndefined();
});

test("a file with keys desk doesn't know about keeps them through a save", async () => {
  writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ later: { token: "x" } }));
  const { connection: c } = connection();
  await c.saveEndpointKey(LOCAL, "sk-local-1");
  expect(credentialsFile()).toEqual({ later: { token: "x" }, keys: { [LOCAL]: { apiKey: "sk-local-1" } } });
});

test("an entry desk doesn't understand, or has extra fields, survives a save and a forget of another key", async () => {
  const odd = { apiKey: "sk-odd-1", organization: "org-1" };
  const strange = ["not", "an", "entry"];
  writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ keys: { [OPENAI]: { apiKey: "sk-openai-1" }, "http://127.0.0.1:4350/v1": odd, "http://127.0.0.1:4351/v1": strange } }));
  const { connection: c } = connection();
  expect(c.keyFor(OPENAI)?.apiKey).toBe("sk-openai-1");
  expect(c.keyFor("http://127.0.0.1:4351/v1")).toBeUndefined();

  await c.saveEndpointKey(LOCAL, "sk-local-1");
  expect(credentialsFile().keys).toEqual({ [OPENAI]: { apiKey: "sk-openai-1" }, "http://127.0.0.1:4350/v1": odd, "http://127.0.0.1:4351/v1": strange, [LOCAL]: { apiKey: "sk-local-1" } });

  await c.forgetEndpointKey(LOCAL);
  expect(credentialsFile().keys).toEqual({ [OPENAI]: { apiKey: "sk-openai-1" }, "http://127.0.0.1:4350/v1": odd, "http://127.0.0.1:4351/v1": strange });
});

test("a key is looked up under the normalized address, so localhost finds the 127.0.0.1 key", async () => {
  const { connection: c } = connection();
  expect(await c.saveEndpointKey("http://localhost:8000/v1/", "sk-local-1")).toBeNull();
  expect(Object.keys(credentialsFile().keys)).toEqual([LOCAL]);
  expect(c.keyFor("http://localhost:8000/v1")?.apiKey).toBe("sk-local-1");
});

test("a key can't be saved for plain http to another machine, or for a bad address", async () => {
  const { connection: c } = connection();
  expect(await c.saveEndpointKey("http://192.168.1.50:8000/v1", "sk-lan-1")).toBe("A key goes only over https or to this machine.");
  expect(await c.saveEndpointKey("http://me:pw@127.0.0.1/v1", "sk-lan-1")).toContain("user name");
  expect(existsSync(join(fake.home, "credentials.json"))).toBe(false);
});

test("a key found in the file is still withheld from plain http to another machine", async () => {
  const lan = "http://192.168.1.50:8000/v1";
  writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ keys: { [lan]: { apiKey: "sk-lan-1" }, "http://localhost:8000/v1": { apiKey: "sk-by-hand" } } }));
  const { connection: c } = connection();
  expect(c.keyFor(lan)).toBeUndefined();
  // Filed under a name, so it isn't the key for the address it normalizes to.
  expect(c.keyFor(LOCAL)).toBeUndefined();
});

test("OPENAI_API_KEY goes only over https, even if the address is changed", () => {
  const { connection: c } = connection({ OPENAI_API_KEY: "sk-openai-env" });
  expect(c.keyFor("http://api.openai.com/v1")).toBeUndefined();
  expect(c.keyFor("https://api.openai.com:443/v1/")?.apiKey).toBe("sk-openai-env");
});

test("the model list ends with each agent that is on and found, and no real one on the fake model", async () => {
  const program = join(fake.home, "kiro-cli");
  writeFileSync(program, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ agents: { kiro: { on: true, path: program }, codex: { on: false } } }));
  const kiro = { id: "kiro", name: "Kiro", provider: "kiro", efforts: [], contextWindow: 0, tools: "native" as const, note: "Kiro's own agent, tools and history" };
  const { connection: c } = connection();
  await c.connect();
  const listed = await c.llm.listModels();
  expect(listed[0]!.id).toBe("fake");
  expect(listed.at(-1)).toEqual(kiro);
  expect(listed.filter((model) => model.provider === "codex")).toEqual([]);

  const script = join(import.meta.dir, "..", "agents", "scripts", "hello.json");
  const devEnv = { DESK_DEV: "1", DESK_AGENT_FAKE: script };
  const onFake = createConnection({ home: fake.home, env: devEnv, forceFake: true, fetch: fakeApi().fetch });
  await onFake.connect();
  const agents = (await onFake.llm.listModels()).filter((model) => model.tools === "native");
  expect(agents).toEqual([{ id: "fake", name: "Fake agent", provider: "fake", efforts: [], contextWindow: 0, tools: "native", note: "Test agent" }]);
});
