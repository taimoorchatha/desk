// What a model's tokens cost, as an estimate (docs/spec/pool.md, "What you
// see"). Each provider package declares its own table with the date it was
// checked; a provider or model with no price shows tokens only. Prices change,
// and a request over a model's long-context threshold costs more than the
// table says, so a price may carry the rates for a long prompt too. Every figure
// shown from here is still labelled "estimated".
import type { Usage } from "../types.ts";
import { ANTHROPIC_PRICES } from "./anthropic-prices.ts";
import { OPENAI_PRICES } from "./openai/prices.ts";
import { ANTHROPIC, kindOf } from "./providers.ts";

// US dollars per million tokens
export type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
// A request whose prompt (input, cache read and cache write) is over `above` tokens
// is charged `rates` for every token in it, not only for those past the line.
export type Price = Rates & { long?: { above: number; rates: Rates } };
export type PriceList = { checked: string; prices: Record<string, Price> };

function listOf(provider: string): PriceList | undefined {
  if (provider === ANTHROPIC) return ANTHROPIC_PRICES;
  if (kindOf(provider) === "openai") return OPENAI_PRICES;
  return undefined;
}

// The API names a model with a date on the end ("claude-haiku-4-5-20251001") when asked for the family's name.
const DATE_SUFFIX = /-\d{8}$/;

export function priceOf(provider: string, model: string): Price | undefined {
  return listOf(provider)?.prices[model.replace(DATE_SUFFIX, "")];
}

export function pricesChecked(provider: string): string | undefined {
  return listOf(provider)?.checked;
}

const PER_MILLION = 1_000_000;

export function isLongPrompt(price: Price | undefined, usage: Usage): boolean {
  if (!price?.long) return false;
  return usage.input + usage.cacheRead + usage.cacheWrite > price.long.above;
}

// isLong comes from isLongPrompt, asked of each request: usage totalled over many requests can't say.
export function costOf(price: Price, usage: Usage, isLong = false): number {
  const rates = isLong && price.long ? price.long.rates : price;
  const dollars = usage.input * rates.input + usage.output * rates.output + usage.cacheRead * rates.cacheRead + usage.cacheWrite * rates.cacheWrite;
  return dollars / PER_MILLION;
}
