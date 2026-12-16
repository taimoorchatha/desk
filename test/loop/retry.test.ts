import { expect, test } from "bun:test";
import { AnthropicError, APIConnectionError, APIError, APIUserAbortError, CredentialsError } from "@anthropic-ai/sdk";
import { isRetryable, retryAfterMs, waitToRetry } from "../../src/loop/retry.ts";

const httpError = (status: number, headers = new Headers()) =>
  APIError.generate(status, { type: "error", error: { type: "x", message: "m" } }, undefined, headers);
// What the SDK throws for an error event inside a stream: no status, only a type.
const streamError = (type: string) => new APIError(undefined, { type: "error", error: { type, message: "m" } }, undefined, undefined);

const cases: [string, unknown, boolean][] = [
  ["408", httpError(408), true],
  ["409", httpError(409), true],
  ["429", httpError(429), true],
  ["500", httpError(500), true],
  ["529", httpError(529), true],
  ["400", httpError(400), false],
  ["401", httpError(401), false],
  ["a dropped connection", new APIConnectionError({ message: "reset" }), true],
  ["an overloaded stream", streamError("overloaded_error"), true],
  ["an api_error stream", streamError("api_error"), true],
  ["a rate-limited stream", streamError("rate_limit_error"), true],
  ["a timed-out stream", streamError("timeout_error"), true],
  ["an invalid request in a stream", streamError("invalid_request_error"), false],
  ["a stream that ended early", new AnthropicError("stream ended without producing a Message"), true],
  ["missing credentials", new CredentialsError("no key"), false],
  ["the SDK's abort", new APIUserAbortError(), false],
  ["an AbortError", new DOMException("stop", "AbortError"), false],
  ["a plain Error", new Error("bug"), false],
];

test.each(cases)("%s is retried: %p", (_, err, expected) => {
  expect(isRetryable(err)).toBe(expected);
});

test("retry-after in seconds overrides the schedule", () => {
  expect(retryAfterMs(httpError(429, new Headers({ "retry-after": "7" })))).toBe(7000);
  expect(retryAfterMs(httpError(429))).toBeUndefined();
  expect(retryAfterMs(httpError(429, new Headers({ "retry-after": "soon" })))).toBeUndefined();
  expect(retryAfterMs(new Error("x"))).toBeUndefined();
});

test("a wait ends early with an AbortError when stopped", async () => {
  const controller = new AbortController();
  const waiting = waitToRetry(60_000, controller.signal);
  controller.abort();
  await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
});
