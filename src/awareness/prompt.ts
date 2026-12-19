// The awareness block at the top of a new chat's system prompt: what desk is,
// the model, provider and price it runs on, its folder, and what desk can do
// (docs/spec/awareness.md). Written once into thread.created, so the request
// builder only ever reads it back.
import { type Endpoint, isLoopbackHost } from "../llm/endpoints.ts";
import { PROFILES } from "../llm/openai/profiles.ts";
import { priceOf } from "../llm/prices.ts";
import { ANTHROPIC, kindOf } from "../llm/providers.ts";
import type { Settings } from "../settings/file.ts";
import type { ModelInfo } from "../types.ts";
import { activeNotes, builtinNotes, type FeatureNote } from "./notes.ts";

// What a chat is told about the model it runs on.
export type ModelFacts = { label: string; provider: string; price: string };
export type ChatFacts = ModelFacts & { workspace: string };

// As the picker shows them: the model list's name, and the provider's name.
export function modelFacts(provider: string, model: string, listed: ModelInfo[] | undefined, settings: Settings): ModelFacts {
  const endpoint = settings.endpoints?.find((each) => each.id === provider);
  const name = listed?.find((info) => info.id === model && (info.provider ?? ANTHROPIC) === provider)?.name;
  const label = name && name !== model ? `${name} (${model})` : model;
  return { label, provider: providerName(provider, endpoint), price: priceLabel(provider, model, endpoint) };
}

function providerName(provider: string, endpoint: Endpoint | undefined): string {
  if (provider === ANTHROPIC) return "Anthropic";
  const preset = PROFILES[kindOf(provider) as keyof typeof PROFILES];
  return endpoint?.name ?? preset?.name ?? provider;
}

// Servers that only run models on the machine they are on. Any other kind on a
// loopback address may be a proxy or an ssh tunnel to a paid or remote model.
const LOCAL_MODEL_KINDS: string[] = ["ollama", "lmstudio", "llamacpp"];

// A known price wins over any guess from the address.
function priceLabel(provider: string, model: string, endpoint: Endpoint | undefined): string {
  const price = priceOf(provider, model);
  if (price) return `$${price.input} in and $${price.output} out per million tokens (estimated)`;
  const isOpenRouterFree = endpoint?.kind === "openrouter" && model.endsWith(":free");
  if (isOpenRouterFree) return "free (an OpenRouter free model)";
  if (!endpoint) return "price unknown";
  const isLoopback = isLoopbackHost(new URL(endpoint.baseUrl).hostname);
  if (!isLoopback) return "price unknown";
  if (LOCAL_MODEL_KINDS.includes(endpoint.kind)) return "free (it runs on this machine)";
  return "no per-token price known; the server is at a local address";
}

export function modelLine(facts: ModelFacts): string {
  return `You run on ${facts.label} from ${facts.provider}. Price: ${facts.price}.`;
}

export function awarenessBlock(facts: ChatFacts, notes: FeatureNote[], hasHelp: boolean): string {
  const lines = [
    "You are a chat in desk, the owner's self-hosted AI workspace. The owner talks to you in a browser; you act through tools.",
    modelLine(facts),
    `This chat started in the folder ${facts.workspace}.`,
  ];
  if (notes.length > 0) {
    lines.push("", hasHelp ? "What desk can do (desk_help with a topic says how):" : "What desk can do:");
    for (const note of notes) lines.push(`- ${note.line}`);
    lines.push("Most are the owner's controls, not your tools: when one would help, say where it is.");
  }
  return lines.join("\n");
}

// The block first, then the owner's own system prompt, kept whole. With the
// block turned off, the owner's prompt alone.
export function chatSystem(facts: ChatFacts, settings: Settings, ownerSystem: string, isYoloOn: boolean): string {
  if (settings.awareness === false) return ownerSystem;
  const hasHelp = !(settings.disabledTools ?? []).includes("desk_help");
  const block = awarenessBlock(facts, activeNotes(settings, builtinNotes, isYoloOn), hasHelp);
  return ownerSystem === "" ? block : `${block}\n\n${ownerSystem}`;
}

// The note a chat gets when the owner switches its model.
export function switchNote(facts: ModelFacts): string {
  return `The owner switched this chat's model. From here on: ${modelLine(facts)}`;
}
