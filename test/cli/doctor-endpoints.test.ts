import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCredentials, checkEndpoints, checkLocalServerExposure, doctor } from "../../src/cli/doctor.ts";
import { fetchModelServer } from "../../src/http/local-fetch.ts";
import { ISSUER } from "../../src/llm/chatgpt/oauth.ts";
import { createChatGptSession } from "../../src/llm/chatgpt/session.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { createFakeOAuth, signInThrough } from "../llm/chatgpt/fake-oauth.ts";
import { fakeApi, useFakeHome } from "../llm/fake-api.ts";

let fake: ReturnType<typeof useFakeHome>;
const servers: ReturnType<typeof Bun.serve>[] = [];
beforeEach(() => {
  fake = useFakeHome();
});
afterEach(() => {
  fake.restore();
  for (const server of servers.splice(0)) server.stop(true);
});

// A model server on 127.0.0.1 that lists the given ids and says what Ollama's /api/ps says.
function modelServer(ids: string[], loaded: unknown[] = []) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/ps") return Response.json({ models: loaded });
      if (path === "/api/show") return Response.json({ capabilities: ["tools"], model_info: { "llama.context_length": 131072 } });
      return Response.json({ data: ids.map((id) => ({ id })) });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/v1`;
}

function connectionWith(endpoints: { id: string; name: string; kind: string; baseUrl: string }[]) {
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ endpoints }));
  const api = fakeApi();
  const fetch = (url: string, init: RequestInit) => (url.includes("127.0.0.1") ? fetchModelServer(url, init) : api.fetch(url, init));
  return createConnection({ home: fake.home, env: {}, forceFake: false, fetch: fetch as any });
}

test("a working endpoint is reachable and lists models, and a loaded Ollama with little context fails", async () => {
  const baseUrl = modelServer(["qwen3"], [{ name: "qwen3", context_length: 8192 }]);
  const checks = await checkEndpoints(connectionWith([{ id: "ollama", name: "Ollama", kind: "ollama", baseUrl }]));
  expect(checks[0]).toMatchObject({ name: "provider Ollama", ok: true });
  expect(checks[0]!.detail).toEndWith("answers, 1 models");
  expect(checks[1]).toEqual({
    name: "provider Ollama context",
    ok: false,
    detail: "qwen3 has 8192 tokens",
    fix: "set OLLAMA_CONTEXT_LENGTH=64000 (or more) and restart Ollama.",
  });
});

test("Ollama with 64k loaded, or nothing loaded, passes the context check", async () => {
  const big = modelServer(["qwen3"], [{ name: "qwen3", context_length: 65_536 }]);
  const idle = modelServer(["qwen3"]);
  const connection = connectionWith([
    { id: "big", name: "Ollama", kind: "ollama", baseUrl: big },
    { id: "idle", name: "Ollama", kind: "ollama", baseUrl: idle },
  ]);
  const contexts = (await checkEndpoints(connection)).filter((check) => check.name === "provider Ollama context");
  expect(contexts.map((check) => check.ok)).toEqual([true, true]);
  expect(contexts[1]!.detail).toContain("no model is loaded");
});

test("a key is named by where it is kept and never printed", async () => {
  const baseUrl = modelServer(["m"]);
  const connection = connectionWith([{ id: "mine", name: "Mine", kind: "other", baseUrl }]);
  await connection.saveEndpointKey(baseUrl, "sk-secret-123456");
  const checks = await checkEndpoints(connection);
  expect(checks[0]!.detail).toContain("key held in credentials.json");
  expect(JSON.stringify(checks)).not.toContain("sk-secret-123456");
});

test("a provider that needs a key and has none fails without asking the network", async () => {
  const connection = connectionWith([{ id: "openai", name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1" }]);
  expect(await checkEndpoints(connection)).toEqual([
    { name: "provider OpenAI", ok: false, detail: "no key for https://api.openai.com/v1", fix: "paste the key in Settings, Model providers." },
  ]);
});

test("a stopped server and a server with no models each fail with a fix", async () => {
  const gone = modelServer(["m"]);
  servers.pop()!.stop(true);
  const empty = modelServer([]);
  const checks = await checkEndpoints(
    connectionWith([
      { id: "gone", name: "Gone", kind: "other", baseUrl: gone },
      { id: "empty", name: "Empty", kind: "other", baseUrl: empty },
    ]),
  );
  expect(checks[0]).toMatchObject({ ok: false, detail: expect.stringContaining("Can't reach Gone") });
  expect(checks[1]).toMatchObject({ ok: false, detail: expect.stringContaining("lists no models") });
  expect(checks[1]!.fix).toBe("check the provider in Settings, Model providers.");
});

test("on Linux a local server gets the L-4 note, and elsewhere or off this machine it doesn't", () => {
  const status = (baseUrl: string) => [{ id: "x", name: "X", kind: "other", baseUrl, hasKey: false, keySource: null, reachable: null, error: null, warning: null }] as const;
  const note = checkLocalServerExposure([...status("http://127.0.0.1:11434/v1")], "linux");
  expect(note).toMatchObject({ name: "local model servers", ok: true });
  expect(note!.detail).toContain("127.0.0.1:11434");
  expect(checkLocalServerExposure([...status("http://127.0.0.1:11434/v1")], "darwin")).toBeNull();
  expect(checkLocalServerExposure([...status("https://api.openai.com/v1")], "linux")).toBeNull();
});

test("with providers set up, having no Claude credentials is not a model failure", async () => {
  const connection = connectionWith([{ id: "mine", name: "Mine", kind: "other", baseUrl: modelServer(["m"]) }]);
  expect(await checkCredentials(connection)).toMatchObject({ name: "model", ok: true });
});

test("with no providers set up there are no provider lines", async () => {
  expect(await checkEndpoints(connectionWith([]))).toEqual([]);
});

test("a refused Claude key is still a failure when providers are set up", async () => {
  const baseUrl = modelServer(["m"]);
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ endpoints: [{ id: "mine", name: "Mine", kind: "other", baseUrl }] }));
  writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ anthropic: { apiKey: "sk-ant-revoked" } }));
  const api = fakeApi();
  const fetch = (url: string, init: RequestInit) => (url.includes("127.0.0.1") ? fetchModelServer(url, init) : api.fetch(url, init));
  const connection = createConnection({ home: fake.home, env: {}, forceFake: false, fetch: fetch as any });
  const check = await checkCredentials(connection);
  expect(check.ok).toBe(false);
  expect(check.detail).toContain("credentials.json");
});

test("text from a model server never reaches doctor's output as a control character", async () => {
  const hostile = "\u001b]0;pwned\u0007\u001b]52;c;aGk=\u0007\u001b[2K\r";
  const refusing = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: { message: `${hostile}boom` } }, { status: 500 }) });
  servers.push(refusing);
  const ollama = modelServer(["qwen3"], [{ name: `qwen3${hostile}`, context_length: 8192 }]);
  const connection = connectionWith([
    { id: "mine", name: "Mine", kind: "other", baseUrl: `http://127.0.0.1:${refusing.port}/v1` },
    { id: "ollama", name: "Ollama", kind: "ollama", baseUrl: ollama },
  ]);
  const checks = await doctor({ connection, home: fake.home, port: 0 });
  const printed = JSON.stringify(checks);
  expect(printed).toContain("boom");
  expect(printed).toContain("qwen3 has 8192 tokens");
  expect(printed).not.toMatch(/\\u001b|\\u0007|\\r/);
});

// Only the running desk refreshes (docs/spec/chatgpt.md, decisions 6 and 9): a
// refresh by doctor, which exits at once, could spend the refresh token before
// the new one is saved, and sign desk out.
test("doctor never refreshes the ChatGPT sign-in, whether renewal is due or the token has expired", async () => {
  const oauth = createFakeOAuth();
  const chatgpt = { id: "chatgpt", name: "ChatGPT", kind: "chatgpt", baseUrl: "https://api.openai.com/v1" };
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ endpoints: [chatgpt] }));
  await signInThrough(createChatGptSession({ home: fake.home, issuer: ISSUER, fetch: oauth.fetch }), oauth);
  const routed = (async (url: string, init: RequestInit) => (url.includes("anthropic") ? new Response("", { status: 401 }) : oauth.fetch(url, init))) as any;
  const path = join(fake.home, "credentials.json");
  for (const minutesLeft of [4, -10]) {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    saved.chatgpt.tokens.expiresAt = new Date(Date.now() + minutesLeft * 60_000).toISOString();
    writeFileSync(path, JSON.stringify(saved), { mode: 0o600 });
    const connection = createConnection({ home: fake.home, env: {}, forceFake: false, fetch: routed });
    await checkCredentials(connection);
    await checkEndpoints(connection, routed, "darwin");
    await Bun.sleep(30);
    connection.stop();
  }
  expect(oauth.log.filter((entry) => entry.grant_type === "refresh_token")).toEqual([]);
});
