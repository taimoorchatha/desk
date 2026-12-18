// The one reader of a stored reply's content. It never looks at which provider
// made the reply: Claude blocks and Responses items are told apart by each
// item's `type`, so a chat stays readable when its provider's package is off
// (docs/spec/providers.md, decision 5).
import type Anthropic from "@anthropic-ai/sdk";
import type { ReplyContent } from "../types.ts";

export type ToolCall = { id: string; name: string; input: unknown };

// The parts of a Responses item that desk reads; every other field is kept as stored.
type OutputPart = { type: string; text?: string; refusal?: string };
type ResponsesMessage = { type: "message"; content: OutputPart[] };
type ResponsesCall = { type: "function_call"; call_id: string; name: string; arguments: string };
type ResponsesReasoning = { type: "reasoning"; summary?: { text: string }[]; content?: { text: string }[] };

// Arguments that aren't a JSON object stay as the text the model sent, so the
// tool runner can quote them back (docs/spec/providers.md, decision 8).
function parsedArguments(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    const isObject = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    return isObject ? parsed : text;
  } catch {
    return text;
  }
}

export function replyText(content: ReplyContent, separator = ""): string {
  const texts: string[] = [];
  for (const block of content) {
    if (block.type === "text") texts.push((block as Anthropic.TextBlock).text);
    if (block.type !== "message") continue;
    for (const part of (block as ResponsesMessage).content) {
      if (part.type === "output_text") texts.push(part.text ?? "");
    }
  }
  return texts.join(separator);
}

export function replyCalls(content: ReplyContent): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const block of content) {
    if (block.type === "tool_use") {
      const { id, name, input } = block as Anthropic.ToolUseBlock;
      calls.push({ id, name, input });
    }
    if (block.type === "function_call") {
      const call = block as ResponsesCall;
      calls.push({ id: call.call_id, name: call.name, input: parsedArguments(call.arguments) });
    }
  }
  return calls;
}

export function replyThinking(content: ReplyContent, separator = ""): string {
  const texts: string[] = [];
  for (const block of content) {
    if (block.type === "thinking") texts.push((block as Anthropic.ThinkingBlock).thinking);
    if (block.type !== "reasoning") continue;
    const reasoning = block as ResponsesReasoning;
    for (const part of [...(reasoning.summary ?? []), ...(reasoning.content ?? [])]) texts.push(part.text);
  }
  return texts.join(separator);
}

const THINKING_TYPES = new Set(["thinking", "redacted_thinking", "reasoning"]);

// Thinking is signed (Claude) or encrypted (Responses), so it can't be edited:
// where it may quote a secret, it is left out instead.
export function withoutThinking(content: ReplyContent): ReplyContent {
  return content.filter((block) => !THINKING_TYPES.has(block.type));
}

// The turn that made a tool call, with that call's input blanked. Its thinking
// planned the call, so it likely quotes the input too: it is left out, because
// it can't be edited and an earlier turn may omit its thinking.
export function withoutCallInput(content: ReplyContent, callId: string): ReplyContent {
  return withoutThinking(content).map((block) => {
    if (block.type === "tool_use" && (block as Anthropic.ToolUseBlock).id === callId) return { ...block, input: {} } as Anthropic.ContentBlock;
    if (block.type === "function_call" && (block as ResponsesCall).call_id === callId) return { ...block, arguments: "{}" };
    return block;
  });
}

// A fully redacted reply keeps its text with the replacement and its calls with
// empty input, so the calls stay paired with their results. Thinking and
// anything else is left out.
export function redactedContent(content: ReplyContent, replacement: string): ReplyContent {
  const kept: ReplyContent = [];
  for (const block of content) {
    if (block.type === "text") kept.push({ type: "text", text: replacement, citations: null });
    if (block.type === "tool_use") kept.push({ ...block, input: {} } as Anthropic.ContentBlock);
    if (block.type === "function_call") kept.push({ ...block, arguments: "{}" });
    if (block.type === "message") kept.push({ ...block, content: redactedParts((block as ResponsesMessage).content, replacement) });
  }
  return kept;
}

function redactedParts(parts: OutputPart[], replacement: string): OutputPart[] {
  const kept: OutputPart[] = [];
  for (const part of parts) {
    if (part.type === "output_text") kept.push({ type: "output_text", text: replacement, annotations: [] } as OutputPart);
    if (part.type === "refusal") kept.push({ type: "refusal", refusal: replacement });
  }
  return kept;
}
