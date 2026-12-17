// A side question (/btw, docs/spec/branches.md) is a branch whose tools stay
// declared exactly as the main thread's, so its requests keep reading the main
// thread's prompt cache, but never run. A change to the tools would start the
// cache over. So every call the model makes ends refused, written with the
// reply that made it: nothing asks the owner, takes a checkpoint, claims a
// file or runs, and the model answers from the conversation instead.
import type Anthropic from "@anthropic-ai/sdk";
import type { EventData } from "../types.ts";

export const REFUSED_OUTPUT =
  "Side questions can't use tools, so this didn't run. Answer from what the conversation already shows, or say what you'd need to check.";

// The results of a side question's calls: each one refused, none run.
export function refuseCalls(executionId: string, calls: Anthropic.ToolUseBlock[]): EventData["tool.ended"][] {
  return calls.map((call): EventData["tool.ended"] => ({ executionId, callId: call.id, status: "error", output: REFUSED_OUTPUT, ms: 0 }));
}
