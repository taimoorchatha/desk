// docs/spec/chatgpt.md, decision 5: the ChatGPT endpoint must never get an API
// key or OPENAI_API_KEY. Its address is OpenAI's own, so a key lookup by
// address would find the API key.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "../../src/llm/connection.ts";
import { useFakeHome } from "./fake-api.ts";

let fake: ReturnType<typeof useFakeHome>;
let sent: { url: string; authorization?: string }[];

beforeEach(() => {
  fake = useFakeHome();
  sent = [];
});
afterEach(() => fake.restore());

function connect() {
  const chatgpt = { id: "chatgpt", name: "ChatGPT", kind: "chatgpt", baseUrl: "https://api.openai.com/v1" };
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ endpoints: [chatgpt] }));
  const savedKey = { keys: { "https://api.openai.com/v1": { apiKey: "sk-saved-DEMO" } } };
  writeFileSync(join(fake.home, "credentials.json"), JSON.stringify(savedKey), { mode: 0o600 });
  const fetchStub = (async (url: string, init: RequestInit) => {
    sent.push({ url, authorization: (init.headers as Record<string, string>).authorization });
    return Response.json({ data: [] });
  }) as any;
  return createConnection({ home: fake.home, env: { OPENAI_API_KEY: "sk-env-DEMO" }, forceFake: false, fetch: fetchStub });
}

test("the API key never goes to the chatgpt endpoint, and nothing is sent without a sign-in", async () => {
  const connection = connect();
  const request = { provider: "chatgpt", model: "m", effort: "high" as const, system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [], maxTokens: 100 };

  expect(connection.status().endpoints[0]).toMatchObject({ hasKey: false, keySource: "signin" });
  const listed = await connection.llm.listModels();
  expect(listed.filter((model) => model.provider === "chatgpt")).toEqual([]);
  await expect(connection.llm.stream(request, () => {}, new AbortController().signal)).rejects.toThrow("Sign in to ChatGPT");
  expect(await connection.checkEndpoint("chatgpt")).toContain("Sign in to ChatGPT");
  expect(await connection.useEndpointKey("chatgpt", "sk-pasted-DEMO")).toContain("Sign in to ChatGPT");
  expect(sent).toEqual([]);
});
