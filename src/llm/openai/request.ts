// Turns desk's request into a Responses API body (docs/spec/providers.md,
// decision 4). Pure: the same request gives the same bytes, and it works item
// by item, so request N's input stays a prefix of request N+1's.
import type Anthropic from "@anthropic-ai/sdk";
import type { EffortMessage, LlmRequest, ModelFacts, ResponsesItem } from "../../types.ts";

// The few places servers differ in what they accept (profiles.ts holds them).
// Left out, toolNamespace means none and sendsMaxOutput means true.
export type RequestProfile = { systemRole: "developer" | "system"; sendsStore: boolean; sendsInclude: boolean; toolNamespace?: string; sendsMaxOutput?: boolean };

type Turn = LlmRequest["messages"][number];

function resultText(content: Anthropic.ToolResultBlockParam["content"]): string {
  if (content === undefined || typeof content === "string") return content ?? "";
  return content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

// Neighbouring text blocks are one user message; a result is an item of its own.
function userItems(content: Anthropic.MessageParam["content"]): ResponsesItem[] {
  const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
  const items: ResponsesItem[] = [];
  let parts: ResponsesItem[] = [];
  function endMessage() {
    if (parts.length > 0) items.push({ type: "message", role: "user", content: parts });
    parts = [];
  }
  for (const block of blocks) {
    if (block.type === "text") parts.push({ type: "input_text", text: block.text });
    if (block.type !== "tool_result") continue;
    endMessage();
    items.push({ type: "function_call_output", call_id: block.tool_use_id, output: resultText(block.content) });
  }
  endMessage();
  return items;
}

// Arguments that aren't a JSON object go back as "{}", so a server whose chat
// template parses them can't fail every later request (decision 8). The
// stored reply still holds what the model sent.
function sendableArguments(text: unknown): string {
  try {
    const parsed: unknown = JSON.parse(String(text));
    const isObject = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    if (isObject) return String(text);
  } catch {}
  return "{}";
}

// A stored reply's items go back as they were stored, but for that one fix.
function replyItems(content: ResponsesItem[], callIds: string[]): ResponsesItem[] {
  return content.map((item) => {
    if (item.type !== "function_call") return item;
    callIds.push(String(item.call_id));
    return { ...item, arguments: sendableArguments(item.arguments) };
  });
}

function itemsOf(turn: Turn, callIds: string[]): ResponsesItem[] {
  if ("output_config" in turn) return [{ type: "configuration_update", reasoning: { effort: (turn as EffortMessage).output_config.effort } }];
  if (turn.role === "assistant") return replyItems(turn.content as ResponsesItem[], callIds);
  return userItems(turn.content as Anthropic.MessageParam["content"]);
}

// callIds: every call the request's earlier replies made, which the response's
// own calls must not repeat.
export function toResponsesBody(req: LlmRequest, profile: RequestProfile, model: ModelFacts): { body: Record<string, unknown>; callIds: string[] } {
  const callIds: string[] = [];
  const system = { type: "message", role: profile.systemRole, content: [{ type: "input_text", text: req.system }] };
  const input = [system, ...req.messages.flatMap((turn) => itemsOf(turn, callIds))];

  const body: Record<string, unknown> = { model: req.model, stream: true, input };
  if (profile.sendsStore) body.store = false;
  if (profile.sendsInclude) body.include = ["reasoning.encrypted_content"];
  if (model.efforts.includes(req.effort)) body.reasoning = { effort: req.effort };
  const sendsMaxOutput = profile.sendsMaxOutput !== false;
  if (sendsMaxOutput && model.maxOutput !== undefined) body.max_output_tokens = Math.min(req.maxTokens, model.maxOutput);
  // Not strict: strict mode makes every field required, and desk's schemas have
  // optional ones. Each tool's parse checks the input anyway.
  if (req.tools.length > 0) {
    const functionTools = req.tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.input_schema, strict: false }));
    body.tools = profile.toolNamespace ? [{ type: "namespace", name: profile.toolNamespace, description: "desk's tools", tools: functionTools }] : functionTools;
  }
  return { body, callIds };
}
