// The chatgpt kind shares OpenAI's address, so the generic key routes would
// reach the OpenAI key. Until its own row exists they refuse it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCredentialRoutes } from "../../src/http/credentials.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { useFakeHome } from "../llm/fake-api.ts";
import { startDesk } from "./server.ts";

let fake: ReturnType<typeof useFakeHome>;
let desk: ReturnType<typeof startDesk>;

beforeEach(() => {
  fake = useFakeHome();
  const endpoints = [
    { id: "openai", name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1" },
    { id: "chatgpt", name: "ChatGPT", kind: "chatgpt", baseUrl: "https://api.openai.com/v1" },
  ];
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ endpoints }));
  writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ keys: { "https://api.openai.com/v1": { apiKey: "sk-saved-DEMO" } } }), { mode: 0o600 });
  const connection = createConnection({ home: fake.home, env: {}, forceFake: false, fetch: (async () => Response.json({ data: [] })) as any });
  desk = startDesk({ extraRoutes: (guard) => createCredentialRoutes({ guard, connection }) });
});
afterEach(() => {
  desk.stop();
  fake.restore();
});

test("the presets leave the chatgpt kind out", async () => {
  const body = await (await desk.api("/api/providers")).json();
  expect(body.presets.some((preset: any) => preset.kind === "chatgpt")).toBe(false);
  expect(body.presets.some((preset: any) => preset.kind === "openai")).toBe(true);
});

test("forgetting the chatgpt key is refused and leaves the OpenAI key", async () => {
  const res = await fetch(`http://${desk.host}/api/credentials?provider=chatgpt`, { method: "DELETE", headers: { ...desk.headers, "content-type": "application/json" } });

  expect(res.status).toBe(400);
  expect(existsSync(join(fake.home, "credentials.json"))).toBe(true);
});
