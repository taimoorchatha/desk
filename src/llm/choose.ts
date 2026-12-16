// Picks the model at start-up: Claude when its credentials work, otherwise a
// fake with a canned reply, so desk still runs and the UI can say why.
import Anthropic from "@anthropic-ai/sdk";
import type { Llm } from "../types.ts";
import { createFakeLlm } from "./fake.ts";

export type LlmMode = "anthropic" | "fake";

const CANNED_REPLY =
  "Hello! This is desk's **fake model**, so this reply is canned. " +
  "To talk to Claude, put `ANTHROPIC_API_KEY` in `~/.env` (or run `ant auth login`), unset `DESK_LLM`, and restart desk.";

export function createCannedLlm(): Llm {
  // Chunked and slowed down so the fake still shows streaming in the UI.
  return createFakeLlm(() => ({ text: CANNED_REPLY, chunks: 12, delayMs: 40 }));
}

export async function chooseLlm(
  real: Llm,
  forceFake: boolean,
  { timeoutMs = 5000 } = {},
): Promise<{ llm: Llm; mode: LlmMode; reason: string }> {
  if (forceFake) return { llm: createCannedLlm(), mode: "fake", reason: "DESK_LLM=fake" };
  // A hung network must not hold up start-up; a slow answer is no proof the credentials are bad.
  let timer: Timer | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const answer = await Promise.race([real.listModels(), timedOut]);
    if (answer === "timeout") {
      return { llm: real, mode: "anthropic", reason: `no answer from the model list in ${timeoutMs} ms, keeping it anyway` };
    }
    return { llm: real, mode: "anthropic", reason: "credentials work" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const noCredentials = err instanceof Anthropic.CredentialsError || err instanceof Anthropic.AuthenticationError;
    if (noCredentials) return { llm: createCannedLlm(), mode: "fake", reason: `no working credentials: ${message}` };
    // Being offline or an API outage is not a reason to fake replies; the
    // real model's errors will show on each failed reply instead.
    return { llm: real, mode: "anthropic", reason: `could not list models, keeping it anyway: ${message}` };
  } finally {
    clearTimeout(timer);
  }
}
