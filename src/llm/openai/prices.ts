// OpenAI's list prices, read from
// developers.openai.com/api/docs/pricing on 2026-12-18. From GPT-5.6 on, a cache
// write (the default 30-minute lifetime) costs 1.25 times the input price. A request
// over 272,000 input tokens, cached ones included, pays the long rates on all its tokens:
// twice the input, cache read and cache write prices, and 1.5 times the output price.
import type { Price, PriceList } from "../prices.ts";

const price = (input: number, cacheRead: number, output: number): Price => {
  const short = { input, output, cacheRead, cacheWrite: input * 1.25 };
  const long = { input: input * 2, output: output * 1.5, cacheRead: cacheRead * 2, cacheWrite: input * 2.5 };
  return { ...short, long: { above: 272_000, rates: long } };
};

export const OPENAI_PRICES: PriceList = {
  checked: "2026-12-18",
  prices: {
    "gpt-6.3-astra": price(8, 0.4, 40),
    "gpt-6.2-astra": price(8, 0.4, 40),
    "gpt-6-astra": price(10, 1, 50),
    "gpt-6.2-sol": price(2, 0.1, 10),
    "gpt-6.1-sol": price(2, 0.1, 10),
    "gpt-6-sol": price(2, 0.2, 10),
    "gpt-6.1-terra": price(1, 0.05, 5),
    "gpt-6-luna": price(0.1, 0.01, 0.5),
  },
};
