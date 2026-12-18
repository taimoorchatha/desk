import { expect, test } from "bun:test";
import type { Endpoint } from "../../../src/llm/endpoints.ts";
import { LlmError } from "../../../src/llm/error.ts";
import { connectionError, failedEventError, httpError } from "../../../src/llm/openai/errors.ts";
import { isRetryable, retryAfterMs } from "../../../src/loop/retry.ts";

const KEY = "sk-secret-key-123";
const openai: Endpoint = { id: "openai", name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1" };
const ollama: Endpoint = { id: "ollama", name: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:11434/v1" };
const vllm: Endpoint = { id: "vllm", name: "vLLM", kind: "vllm", baseUrl: "http://127.0.0.1:8000/v1" };
const ctx = (endpoint: Endpoint, apiKey: string | undefined = undefined) => ({ endpoint, model: "gpt-6-astra", apiKey });
const body = (message: string, code?: string) => JSON.stringify({ error: { message, code } });

test("a refused connection is Can't reach, and it is worth another try", () => {
  const error = connectionError(ctx(ollama));

  expect(error.message).toBe("Can't reach Ollama at 127.0.0.1:11434. Is it running?");
  expect(isRetryable(error)).toBe(true);
});

test("a refused key says so with the API's reason, scrubbed of the key, and isn't retried", () => {
  const error = httpError(401, body(`Incorrect API key provided: ${KEY}.`), new Headers(), ctx(openai, KEY));

  expect(error.message).toBe("The key for OpenAI was refused: Incorrect API key provided: [key].");
  expect(isRetryable(error)).toBe(false);
  expect(httpError(401, "", new Headers(), ctx(openai)).message).toBe("OpenAI wants a key for this address.");
});

test("a chat too long for the model's context says so in plain words", () => {
  const byCode = httpError(400, body("whatever", "context_length_exceeded"), new Headers(), ctx(openai, KEY));
  const byWords = httpError(400, body("This model's maximum context length is 8192 tokens."), new Headers(), ctx(ollama));

  const plain = "This chat is longer than gpt-6-astra's context. Start a new chat or pick a model with more context.";
  expect(byCode.message).toBe(plain);
  expect(byWords.message).toBe(plain);
  expect(isRetryable(byWords)).toBe(false);
});

test("passing trouble is retried and honours retry-after; a bad request is not", () => {
  const limited = httpError(429, body("Slow down"), new Headers({ "retry-after": "7" }), ctx(openai, KEY));

  expect(isRetryable(limited)).toBe(true);
  expect(retryAfterMs(limited)).toBe(7000);
  for (const status of [408, 409, 500, 503]) expect(httpError(status, "", new Headers(), ctx(openai, KEY)).retryable).toBe(true);
  expect(httpError(400, body("bad field"), new Headers(), ctx(openai, KEY))).toMatchObject({ retryable: false, message: "OpenAI answered 400: bad field" });
});

test("a vLLM error about tools says how to start it", () => {
  const error = httpError(400, body('"auto" tool choice requires --enable-auto-tool-choice'), new Headers(), ctx(vllm));

  expect(error.message).toEndWith("Start vLLM with --enable-auto-tool-choice and --tool-call-parser.");
  expect(httpError(400, body("tool problem"), new Headers(), ctx(ollama)).message).not.toContain("vLLM");
});

test("a failed or error event is retried only for a server error or a rate limit", () => {
  expect(failedEventError({ code: "server_error", message: "oops" }, ctx(openai)).retryable).toBe(true);
  expect(failedEventError({ code: "rate_limit_exceeded", message: "slow" }, ctx(openai)).retryable).toBe(true);
  expect(failedEventError({ code: "invalid_prompt", message: "no" }, ctx(openai)).retryable).toBe(false);
  expect(failedEventError({ code: "context_length_exceeded" }, ctx(openai, KEY)).message).toContain("longer than gpt-6-astra's context");
  expect(failedEventError({ message: `bad ${KEY}` }, ctx(openai, KEY))).toBeInstanceOf(LlmError);
  expect(failedEventError({ message: `bad ${KEY}` }, ctx(openai, KEY)).message).toBe("OpenAI reported an error: bad [key]");
});
