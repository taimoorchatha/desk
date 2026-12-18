import { expect, test } from "bun:test";
import { costOf, isLongPrompt, priceOf, pricesChecked } from "../../src/llm/prices.ts";

const usage = { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 500_000 };

test("a Claude model's cost adds its four prices, per million tokens", () => {
  const price = priceOf("anthropic", "claude-opus-5-5")!;
  // 1M x $4 + 0.1M x $20 + 2M x $0.20 + 0.5M x $5
  expect(costOf(price, usage)).toBeCloseTo(4 + 2 + 0.4 + 2.5);
});

test("a model named with a date is priced as its family", () => {
  expect(priceOf("anthropic", "claude-haiku-4-5-20251001")).toEqual(priceOf("anthropic", "claude-haiku-4-5"));
  expect(priceOf("anthropic", "claude-haiku-4-5")).toBeDefined();
});

test("OpenAI's second endpoint is priced like its first, and a cache write costs 1.25 times the input price", () => {
  const price = priceOf("openai-2", "gpt-6.2-sol")!;
  expect(price).toMatchObject({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
  expect(priceOf("openai", "gpt-6.3-astra")!.cacheWrite).toBe(10);
  expect(priceOf("openai", "gpt-6-luna")!.cacheWrite).toBe(0.125);
});

test("no price for an unknown model, a local server or the fake model, and each list says when it was checked", () => {
  expect(priceOf("anthropic", "fake")).toBeUndefined();
  expect(priceOf("anthropic", "gpt-6-luna")).toBeUndefined();
  expect(priceOf("ollama", "gpt-6-luna")).toBeUndefined();
  expect(pricesChecked("anthropic")).toBe("2026-12-18");
  expect(pricesChecked("openai")).toBe("2026-12-18");
  expect(pricesChecked("ollama")).toBeUndefined();
});

test("a request over a model's long-context line is priced at the long rates, on every token", () => {
  const haiku = priceOf("anthropic", "claude-haiku-5-5")!;
  // 1k in, 149k read from the cache, 1k out: a 150k prompt is over Haiku 5.5's 100k line
  const reply = { input: 1_000, output: 1_000, cacheRead: 149_000, cacheWrite: 0 };
  expect(isLongPrompt(haiku, reply)).toBe(true);
  expect(costOf(haiku, reply, true)).toBeCloseTo((1_000 * 0.5 + 149_000 * 0.05 + 1_000 * 2.5) / 1e6, 8);
  expect(costOf(haiku, reply)).toBeCloseTo((1_000 * 0.1 + 149_000 * 0.01 + 1_000 * 0.5) / 1e6, 8);

  const sol = priceOf("openai", "gpt-6.2-sol")!;
  expect(isLongPrompt(sol, { ...reply, cacheRead: 271_000 })).toBe(false);
  expect(isLongPrompt(sol, { ...reply, cacheRead: 271_001 })).toBe(true);
  // the pricing page's gpt-6.2-sol long row: input 4, output 15, cache read 0.2, cache write 5
  expect(sol.long!.rates).toEqual({ input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 });
  expect(priceOf("openai", "gpt-6.3-astra")!.long!.rates).toEqual({ input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 });
  expect(isLongPrompt(priceOf("anthropic", "claude-opus-5-5"), { ...reply, cacheRead: 5_000_000 })).toBe(false);
});
