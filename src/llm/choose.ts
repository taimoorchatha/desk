// Picks the model at start-up: Claude when its credentials work, otherwise a
// fake with a canned reply, so desk still runs and the UI can say why.
import Anthropic from "@anthropic-ai/sdk";
import type { Llm } from "../types.ts";
import { createFakeLlm } from "./fake.ts";

export type LlmMode = "anthropic" | "fake";

const CANNED_REPLY =
  "Hello! This is desk's **fake model**, so this reply is canned. " +
  "To talk to Claude, set `ANTHROPIC_API_KEY` (or run `ant auth login`), unset `DESK_LLM`, and restart desk.";

export function createCannedLlm(): Llm {
  // Chunked and slowed down so the fake still shows streaming in the UI.
  return createFakeLlm(() => ({ text: CANNED_REPLY, chunks: 12, delayMs: 40 }));
}

export async function chooseLlm(real: Llm, forceFake: boolean): Promise<{ llm: Llm; mode: LlmMode; reason: string }> {
  if (forceFake) return { llm: createCannedLlm(), mode: "fake", reason: "DESK_LLM=fake" };
  try {
    await real.listModels();
    return { llm: real, mode: "anthropic", reason: "credentials work" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const noCredentials = err instanceof Anthropic.CredentialsError || err instanceof Anthropic.AuthenticationError;
    if (noCredentials) return { llm: createCannedLlm(), mode: "fake", reason: `no working credentials: ${message}` };
    // Being offline or an API outage is not a reason to fake replies; the
    // real model's errors will show on each failed reply instead.
    return { llm: real, mode: "anthropic", reason: `could not list models, keeping it anyway: ${message}` };
  }
}
