// Anthropic's list prices, read from platform.claude.com/docs/en/about-claude/pricing
// on 2026-12-18. Cache writes are the 5-minute price, the one desk's requests use.
// Claude Haiku 5.5 costs five times as much on every rate for a prompt over 100,000 tokens.
import type { Price, PriceList } from "./prices.ts";

const price = (input: number, cacheWrite: number, cacheRead: number, output: number): Price => ({ input, output, cacheRead, cacheWrite });
const HAIKU_5_5 = price(0.1, 0.125, 0.01, 0.5);

export const ANTHROPIC_PRICES: PriceList = {
  checked: "2026-12-18",
  prices: {
    "claude-fable-5-2": price(8, 10, 0.2, 40),
    "claude-mythos-5-2": price(8, 10, 0.2, 40),
    "claude-fable-5-1": price(10, 12.5, 0.25, 50),
    "claude-mythos-5-1": price(10, 12.5, 0.25, 50),
    "claude-fable-5": price(10, 12.5, 1, 50),
    "claude-mythos-5": price(10, 12.5, 1, 50),
    "claude-opus-5-5": price(4, 5, 0.2, 20),
    "claude-opus-5": price(5, 6.25, 0.5, 25),
    "claude-opus-4-8": price(5, 6.25, 0.5, 25),
    "claude-opus-4-7": price(5, 6.25, 0.5, 25),
    "claude-opus-4-6": price(5, 6.25, 0.5, 25),
    "claude-opus-4-5": price(5, 6.25, 0.5, 25),
    "claude-sonnet-5-5": price(2, 2.5, 0.1, 10),
    "claude-sonnet-5": price(2, 2.5, 0.2, 10),
    "claude-sonnet-4-6": price(3, 3.75, 0.3, 15),
    "claude-haiku-5-5": { ...HAIKU_5_5, long: { above: 100_000, rates: price(0.5, 0.625, 0.05, 2.5) } },
    "claude-haiku-4-5": price(1, 1.25, 0.1, 5),
  },
};
