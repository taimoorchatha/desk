// Spots a reply where a small model wrote a tool call as text instead of
// calling the tool (docs/spec/providers.md, decision 8). The caller shows a
// hint under the text; the hint is never sent back to the model.
import type { ReplyContent } from "../types.ts";
import { replyCalls, replyText } from "./content.ts";

// The markers small models use for a call: Qwen and Hermes, Mistral, Llama.
const TEXT_CALL_MARKERS = ["<tool_call>", "[TOOL_CALLS]", "<|python_tag|>"];

export function wroteToolCallAsText(content: ReplyContent): boolean {
  const hasRealCalls = replyCalls(content).length > 0;
  if (hasRealCalls) return false;

  const text = replyText(content);
  return TEXT_CALL_MARKERS.some((marker) => text.includes(marker));
}
