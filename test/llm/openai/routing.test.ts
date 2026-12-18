// The connection routes a request by its chat's provider, lists every working
// endpoint's models, and keeps a key to the address it was saved for.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "../../../src/llm/connection.ts";
import type { LlmRequest } from "../../../src/types.ts";
import { useFakeHome } from "../fake-api.ts";
import { recorded, startFakeServer } from "./fake-server.ts";

let home: ReturnType<typeof useFakeHome>;
const servers: ReturnType<typeof startFakeServer>[] = [];
const request = (provider?: string): LlmRequest => ({ ...(provider ? { provider } : {}), model: "fake-model", effort: "high", system: "s", messages: [{ role: "user", content: "Hi" }], tools: [], maxTokens: 100 });
const run = (c: ReturnType<typeof createConnection>, provider?: string) => c.llm.stream(request(provider), () => {}, new AbortController().signal);

function serve() {
  const server = startFakeServer([recorded("text-reply")]);
  servers.push(server);
  return server;
}
function connect(endpoints: { id: string; kind: string; baseUrl: string }[], forceFake = false) {
  const list = endpoints.map((endpoint) => ({ name: endpoint.id, ...endpoint }));
  writeFileSync(join(home.home, "settings.json"), JSON.stringify({ endpoints: list }));
  return createConnection({ home: home.home, env: {}, forceFake, timeoutMs: 500 });
}

beforeEach(() => void (home = useFakeHome()));
afterEach(() => {
  servers.splice(0).forEach((server) => server.stop());
  home.restore();
});

test("a chat on an endpoint goes to that endpoint, and a chat with no provider to the current model", async () => {
  const server = serve();
  const c = connect([{ id: "vllm", kind: "vllm", baseUrl: server.baseUrl }]);

  const onEndpoint = await run(c, "vllm");
  const onClaude = await run(c);

  expect(onEndpoint).toMatchObject({ provider: "vllm", stopReason: "end_turn" });
  expect(server.received.length).toBe(1);
  expect(JSON.stringify(onClaude.content)).toContain("fake model");
});

test("a provider that isn't set up, or any endpoint under DESK_LLM=fake, fails without a request", async () => {
  const server = serve();
  const live = connect([{ id: "vllm", kind: "vllm", baseUrl: server.baseUrl }]);
  const fake = connect([{ id: "vllm", kind: "vllm", baseUrl: server.baseUrl }], true);

  expect(run(live, "gone")).rejects.toThrow("This chat's provider, gone, isn't set up.");
  expect(run(fake, "vllm")).rejects.toThrow("This chat's provider, vllm, isn't set up.");
  expect(await fake.llm.listModels()).toMatchObject([{ id: "fake" }]);
  expect(server.received).toEqual([]);
});

test("an endpoint that needs a key and has none fails before any request", async () => {
  const c = connect([{ id: "openai", kind: "openai", baseUrl: "https://api.openai.com/v1" }]);

  expect(run(c, "openai")).rejects.toThrow("openai needs a key");
  expect(await c.llm.listModels()).toMatchObject([{ id: "fake" }]);
});

test("the models of every working endpoint are listed, the fake only when none works, and a list is kept until Refresh", async () => {
  const server = serve();
  const c = connect([{ id: "vllm", kind: "vllm", baseUrl: server.baseUrl }, { id: "down", kind: "vllm", baseUrl: "http://127.0.0.1:9/v1" }]);

  expect(await c.llm.listModels()).toEqual([{ id: "fake-model", name: "fake-model", contextWindow: 0, efforts: [], tools: "unknown", provider: "vllm" }]);
  await c.llm.listModels();
  expect(server.listed.length).toBe(1);
  c.refreshModels();
  await c.llm.listModels();
  expect(server.listed.length).toBe(2);
  expect((await connect([{ id: "down", kind: "vllm", baseUrl: "http://127.0.0.1:9/v1" }]).llm.listModels())[0]!.id).toBe("fake");
});

test("a key goes to the address it was saved for, and an endpoint moved to another address has none", async () => {
  const [first, second] = [serve(), serve()];
  const c = connect([{ id: "vllm", kind: "vllm", baseUrl: first.baseUrl }]);
  expect(await c.useEndpointKey("vllm", "sk-vllm")).toBeNull();

  await run(c, "vllm");
  expect(first.received.map((received) => received.hasAuthorization)).toEqual([true]);

  writeFileSync(join(home.home, "settings.json"), JSON.stringify({ endpoints: [{ id: "vllm", name: "vllm", kind: "vllm", baseUrl: second.baseUrl }] }));
  await run(c, "vllm");
  expect(second.received.map((received) => received.hasAuthorization)).toEqual([false]);
});
