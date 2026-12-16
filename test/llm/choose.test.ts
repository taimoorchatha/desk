import { expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { createAnthropicLlm } from "../../src/llm/anthropic.ts";
import { chooseLlm } from "../../src/llm/choose.ts";
import type { Llm, LlmRequest } from "../../src/types.ts";

function llmWhoseListThrows(err: unknown): Llm {
  return {
    listModels: async () => {
      throw err;
    },
    stream: async () => {
      throw new Error("not used");
    },
  };
}

function llmWithModels(): Llm {
  return { ...llmWhoseListThrows(null), listModels: async () => [] };
}

const request: LlmRequest = { model: "m", effort: "medium", system: "s", messages: [], tools: [], maxTokens: 10 };

test("DESK_LLM=fake uses the fake without asking the real model", async () => {
  const chosen = await chooseLlm(llmWhoseListThrows(new Error("should not be called")), true);
  expect(chosen.mode).toBe("fake");
  const result = await chosen.llm.stream(request, () => {}, new AbortController().signal);
  expect(result.content[0]).toMatchObject({ type: "text" });
});

test("working credentials keep the real model", async () => {
  const real = llmWithModels();
  const chosen = await chooseLlm(real, false);
  expect(chosen.mode).toBe("anthropic");
  expect(chosen.llm).toBe(real);
});

test("missing credentials fall back to the fake", async () => {
  const chosen = await chooseLlm(llmWhoseListThrows(new Anthropic.CredentialsError("none found")), false);
  expect(chosen.mode).toBe("fake");
  expect(chosen.reason).toContain("none found");
});

test("a rejected API key falls back to the fake", async () => {
  const body = { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } };
  const fetch = async () => Response.json(body, { status: 401 });
  const client = new Anthropic({ apiKey: "bad-key", fetch: fetch as any, maxRetries: 0 });
  const chosen = await chooseLlm(createAnthropicLlm(client), false);
  expect(chosen.mode).toBe("fake");
});

test("other failures, like being offline, keep the real model", async () => {
  const real = llmWhoseListThrows(new Error("fetch failed"));
  const chosen = await chooseLlm(real, false);
  expect(chosen.mode).toBe("anthropic");
  expect(chosen.llm).toBe(real);
});

test("a model list that never answers keeps the real model after the timeout", async () => {
  const real: Llm = { ...llmWithModels(), listModels: () => new Promise(() => {}) };
  const chosen = await chooseLlm(real, false, { timeoutMs: 20 });
  expect(chosen.mode).toBe("anthropic");
  expect(chosen.llm).toBe(real);
  expect(chosen.reason).toContain("no answer");
});
