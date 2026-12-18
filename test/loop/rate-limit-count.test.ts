// Each retry after a 429 or 529 is counted for its model, for Activity.
import { expect, test } from "bun:test";
import { APIError } from "@anthropic-ai/sdk";
import { createBus } from "../../src/bus.ts";
import { LlmError } from "../../src/llm/error.ts";
import { rateLimitStatus } from "../../src/loop/retry.ts";
import { streamWithRetries } from "../../src/loop/stream.ts";
import { rateLimitsLastHour } from "../../src/pool/rate-limits.ts";
import type { Llm, LlmRequest, LlmResult } from "../../src/types.ts";

const result: LlmResult = { model: "m", content: [], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };

// A model that fails with each error in turn, then answers
async function sendThrough(model: string, failures: unknown[]) {
  const queue = [...failures];
  const llm: Llm = {
    listModels: async () => [],
    stream: async () => {
      if (queue.length > 0) throw queue.shift();
      return result;
    },
  };
  const request: LlmRequest = { model, effort: "medium", system: "s", messages: [], tools: [], maxTokens: 1 };
  const deps = { llm, bus: createBus(), retryDelaysMs: [0, 0, 0], isDraining: () => false, drainStarted: new AbortController().signal };
  await streamWithRetries(deps, "t1", { executionId: "e1", text: "", pending: "" }, request, new AbortController().signal);
  return rateLimitsLastHour().filter((count) => count.model === model);
}

test("two 429s in a row count twice for that model, and nothing for another", async () => {
  const tooMany = () => new LlmError("rate limited", { status: 429, retryable: true });
  expect(await sendThrough("limited-model", [tooMany(), tooMany()])).toEqual([{ model: "limited-model", status: 429, count: 2 }]);
  expect(rateLimitsLastHour().filter((count) => count.model === "other-model")).toEqual([]);
});

test("an overloaded reply counts as a 529, and a server error that isn't a limit counts for nothing", async () => {
  const overloaded = new LlmError("overloaded", { status: 529, retryable: true });
  const broken = new LlmError("server error", { status: 500, retryable: true });
  expect(await sendThrough("busy-model", [overloaded, broken])).toEqual([{ model: "busy-model", status: 529, count: 1 }]);
});

test("a Claude error is told by its status, or by its type inside a stream", () => {
  const sdk = (status: number | undefined, type?: string) => new APIError(status, { type: "error", error: { type: type ?? "x", message: "m" } }, undefined, undefined);
  expect(rateLimitStatus(sdk(429))).toBe(429);
  expect(rateLimitStatus(sdk(undefined, "rate_limit_error"))).toBe(429);
  expect(rateLimitStatus(sdk(undefined, "overloaded_error"))).toBe(529);
  expect(rateLimitStatus(sdk(500, "overloaded_error"))).toBeUndefined();
  expect(rateLimitStatus(new Error("x"))).toBeUndefined();
});
