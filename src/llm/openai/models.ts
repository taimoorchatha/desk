// What desk knows about OpenAI's own models, which GET /v1/models doesn't say
// (docs/spec/providers.md, decision 7). Read from each model's page on
// developers.openai.com on 2026-12-18.
import type { Effort, ModelInfo } from "../../types.ts";

// Models that take a `configuration_update` item to change effort mid-chat
// without changing the cached prefix. OpenAI's guides say "supported GPT-6 and
// later models" and list none; these two have examples. A model the opt-in
// real-model test finds refusing the item leaves the list. Any other model
// gets the newest effort at the top level, which costs one full-price request.
export const OPENAI_EFFORT_MESSAGE_MODELS = new Set(["gpt-6-astra", "gpt-6.3-astra"]);

// desk's levels. OpenAI's `none` isn't one yet (providers.md, "Later"). The
// pages for gpt-6.2-sol and gpt-6.2-astra don't list their levels, so they
// get the same five until the real-model test says otherwise.
const LEVELS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
const CONTEXT = 1_050_000;
const MAX_OUTPUT = 128_000;

const NAMES: Record<string, string> = {
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6-luna": "GPT-6 Luna",
};

// Not every id /v1/models lists is a chat model. An id that starts with gpt-
// and isn't in the table is offered as "not yet known to desk"; any other is left out.
export function openAiModelInfo(id: string): ModelInfo | undefined {
  const name = NAMES[id];
  if (name) {
    return { id, name, contextWindow: CONTEXT, efforts: LEVELS, tools: "native", vision: true, thinking: true, maxOutput: MAX_OUTPUT };
  }
  if (!id.startsWith("gpt-")) return undefined;
  return { id, name: id, contextWindow: 0, efforts: [], tools: "unknown", note: "Not yet known to desk." };
}
