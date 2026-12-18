import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "../../src/llm/connection.ts";
import { useFakeHome } from "../llm/fake-api.ts";

let fake: ReturnType<typeof useFakeHome>;
let proxy: ReturnType<typeof Bun.serve>;
let server: ReturnType<typeof Bun.serve>;
let proxied: string[];
let served: (string | null)[];
const savedEnv = { http_proxy: process.env.http_proxy, HTTP_PROXY: process.env.HTTP_PROXY };

beforeEach(() => {
  fake = useFakeHome();
  proxied = [];
  served = [];
  proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (proxied.push(req.url), Response.json({ data: [] })) });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (served.push(req.headers.get("authorization")), Response.json({ data: [] })) });
  process.env.http_proxy = `http://127.0.0.1:${proxy.port}`;
  process.env.HTTP_PROXY = process.env.http_proxy;
  const baseUrl = `http://localhost:${server.port}/v1`;
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ endpoints: [{ id: "vllm", name: "vLLM", kind: "vllm", baseUrl }] }));
});

afterEach(() => {
  proxy.stop(true);
  server.stop(true);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fake.restore();
});

test("a key for a server on this machine never goes through an http proxy in the environment", async () => {
  const c = createConnection({ home: fake.home, env: {}, forceFake: true });
  expect(await c.useEndpointKey("vllm", "sk-vllm-secret")).toBeNull();
  expect(await c.checkEndpoint("vllm")).toBe("ok");
  expect(proxied).toEqual([]);
  expect(served).toEqual(["Bearer sk-vllm-secret", "Bearer sk-vllm-secret"]);
});
