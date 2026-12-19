// The model lists, on answers recorded from each kind of server.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Endpoint } from "../../../src/llm/endpoints.ts";
import { listModels, type ListOptions } from "../../../src/llm/openai/list.ts";

const answer = (name: string) => readFileSync(join(import.meta.dir, "answers", `${name}.json`), "utf8");
const endpoint = (kind: Endpoint["kind"], baseUrl: string): Endpoint => ({ id: kind, name: kind, kind, baseUrl });

// Answers each URL from `answers`; any other URL is a 404.
function options(answers: Record<string, string>, apiKey?: string): ListOptions & { asked: { url: string; authorization: string | undefined }[] } {
  const asked: { url: string; authorization: string | undefined }[] = [];
  const fetchIt = async (url: string, init: RequestInit) => {
    asked.push({ url, authorization: (init.headers as Record<string, string>).authorization });
    const body = answers[url];
    return body === undefined ? new Response("", { status: 404 }) : new Response(body, { headers: { "content-type": "application/json" } });
  };
  return { apiKey, fetch: fetchIt, timeoutMs: 1000, asked };
}

test("OpenAI's ids become the table's models, an unknown gpt- id is noted, and the rest are left out", async () => {
  const opts = options({ "https://api.openai.com/v1/models": answer("openai-models") }, "sk-test");
  const models = await listModels(endpoint("openai", "https://api.openai.com/v1"), opts);

  expect(models.map((model) => [model.id, model.provider, model.tools])).toEqual([["gpt-6.3-astra", "openai", "native"], ["gpt-7-nova", "openai", "unknown"]]);
  expect(models[0]).toMatchObject({ name: "GPT-6.3 Astra", contextWindow: 1_050_000, maxOutput: 128_000 });
  expect(opts.asked[0]!.authorization).toBe("Bearer sk-test");
});

test("OpenRouter's list gives context, output limit, tools, images and reasoning", async () => {
  const opts = options({ "https://openrouter.ai/api/v1/models": answer("openrouter-models") }, "sk-or");
  const [oss, chatty] = await listModels(endpoint("openrouter", "https://openrouter.ai/api/v1"), opts);

  expect(oss).toEqual({ id: "openai/gpt-oss-120b", name: "OpenAI: gpt-oss-120b", contextWindow: 131072, efforts: [], tools: "native", vision: false, thinking: true, maxOutput: 32768, provider: "openrouter" });
  expect(chatty).toMatchObject({ tools: "none", vision: true, thinking: false });
  expect("maxOutput" in chatty!).toBe(false);
});

test("a server that lists ids only gives models with everything unknown", async () => {
  const opts = options({ "http://127.0.0.1:8000/v1/models": '{"data":[{"id":"qwen3"}]}' });
  const models = await listModels(endpoint("vllm", "http://127.0.0.1:8000/v1"), opts);

  expect(models).toEqual([{ id: "qwen3", name: "qwen3", contextWindow: 0, efforts: [], tools: "unknown", provider: "vllm" }]);
  expect(opts.asked[0]!.authorization).toBeUndefined();
});

test("a refusal or a list desk can't read is an error, so the connection can leave that endpoint out", async () => {
  const refused = options({});
  const garbled = options({ "http://127.0.0.1:8000/v1/models": '{"data":"nope"}' });

  expect(listModels(endpoint("vllm", "http://127.0.0.1:8000/v1"), refused)).rejects.toThrow("answered 404 to the model list");
  expect(listModels(endpoint("vllm", "http://127.0.0.1:8000/v1"), garbled)).rejects.toThrow();
});

test("Ollama's capabilities, context and thinking levels come from /api/show, with a note on its small default context", async () => {
  const opts = options({
    "http://127.0.0.1:11434/v1/models": '{"data":[{"id":"qwen3"}]}',
    "http://127.0.0.1:11434/api/show": answer("ollama-show-tools"),
  });
  const [qwen] = await listModels(endpoint("ollama", "http://127.0.0.1:11434/v1"), opts);

  expect(qwen).toEqual({ id: "qwen3", name: "qwen3", contextWindow: 40960, efforts: ["low", "medium", "high"], tools: "native", vision: false, thinking: true, note: expect.stringContaining("OLLAMA_CONTEXT_LENGTH"), provider: "ollama" });
});

test("an Ollama model without the tools capability is no tools, and a failed show leaves it unknown", async () => {
  const shown = { "http://127.0.0.1:11434/api/show": answer("ollama-show-plain") };
  const [plain] = await listModels(endpoint("ollama", "http://127.0.0.1:11434/v1"), options({ "http://127.0.0.1:11434/v1/models": '{"data":[{"id":"llava"}]}', ...shown }));
  const [unknown] = await listModels(endpoint("ollama", "http://127.0.0.1:11434/v1"), options({ "http://127.0.0.1:11434/v1/models": '{"data":[{"id":"llava"}]}' }));

  expect(plain).toMatchObject({ tools: "none", vision: true, thinking: false, contextWindow: 8192, efforts: [] });
  expect("note" in plain!).toBe(false);
  expect(unknown).toMatchObject({ tools: "unknown", contextWindow: 0 });
});

test("LM Studio's models: loaded context wins, untrained models get prompted tools, embeddings are left out", async () => {
  const models = await listModels(endpoint("lmstudio", "http://127.0.0.1:1234/v1"), options({ "http://127.0.0.1:1234/api/v1/models": answer("lmstudio-models") }));

  expect(models).toEqual([
    { id: "qwen/qwen3-8b", name: "Qwen3 8B", contextWindow: 16384, efforts: ["low", "high"], tools: "native", vision: false, thinking: true, provider: "lmstudio" },
    { id: "tiny/chat", name: "tiny/chat", contextWindow: 4096, efforts: [], tools: "prompted", vision: true, thinking: false, provider: "lmstudio" },
  ]);
});

test("a model list larger than 8 MB is refused without reading the rest", async () => {
  let sentMb = 0;
  const chunk = new TextEncoder().encode(" ".repeat(1024 * 1024));
  const endless = new ReadableStream({ pull: (controller) => (sentMb++, controller.enqueue(chunk)) });
  const opts: ListOptions = { apiKey: undefined, fetch: async () => new Response(endless), timeoutMs: 1000 };

  await expect(listModels(endpoint("other", "http://127.0.0.1:9/v1"), opts)).rejects.toThrow("larger than 8 MB");
  expect(sentMb).toBeLessThan(20);
});

test("ChatGPT's {models: [...]} keeps the listed ones in its order, by display name, with OpenAI's facts", async () => {
  const models = [
    { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol (plan)", visibility: "list" },
    { slug: "gpt-6-hidden", display_name: "Hidden", visibility: "hide" },
    { slug: "codex-next", display_name: "Codex Next", visibility: "list" },
  ];
  const opts = options({ "https://api.openai.com/v1/models": JSON.stringify({ models }) }, "fake-access");
  const listed = await listModels(endpoint("chatgpt", "https://api.openai.com/v1"), opts);

  expect(listed.map((model) => [model.id, model.name, model.provider, model.tools])).toEqual([
    ["gpt-6.2-sol", "GPT-6.2 Sol (plan)", "chatgpt", "native"],
    ["codex-next", "Codex Next", "chatgpt", "unknown"],
  ]);
  expect(listed[0]).toMatchObject({ contextWindow: 1_050_000, efforts: ["low", "medium", "high", "xhigh", "max"] });
  expect(listed[1]!.note).toBe("Not yet known to desk.");
});
