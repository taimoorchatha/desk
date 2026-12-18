// The one list of provider packages (docs/spec/providers.md, decision 4): what
// the request builder, which stays pure, needs to know about the provider a
// chat is pinned to. Static data, never a lookup of settings.
import { takesEffortMessages as claudeTakesEffortMessages } from "./models.ts";
import { OPENAI_EFFORT_MESSAGE_MODELS } from "./openai/models.ts";

export const ANTHROPIC = "anthropic";

// Absent means Anthropic, so every chat made before providers is one.
export function providerOf(thing: { provider?: string }): string {
  return thing.provider ?? ANTHROPIC;
}

// An endpoint's id comes from its kind: "openai", then "openai-2".
export function kindOf(provider: string): string {
  return provider.replace(/-\d+$/, "");
}

export function takesEffortMessages(provider: string, model: string): boolean {
  if (provider === ANTHROPIC) return claudeTakesEffortMessages(model);
  if (kindOf(provider) === "openai") return OPENAI_EFFORT_MESSAGE_MODELS.has(model);
  return false;
}
