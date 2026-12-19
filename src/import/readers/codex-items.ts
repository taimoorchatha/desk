// Codex `response_item` payloads (OpenAI Responses items) turned into the common
// form. Item shapes: https://github.com/openai/codex/blob/main/codex-rs/protocol/src/models.rs
import type { ImportedChat } from "../form.ts";
import { asString, count, countNamed, isObject, toJson } from "./shared.ts";

type Rec = Record<string, unknown>;

// Codex puts its own context into the conversation as user messages.
const INJECTED = ["<environment_context>", "<user_instructions>", "# AGENTS.md instructions", "<INSTRUCTIONS>"];
export const isInjected = (text: string) => INJECTED.some((start) => text.trimStart().startsWith(start));

function parts(content: unknown): Rec[] {
  return Array.isArray(content) ? content.filter(isObject) : [];
}

// A tool's output is a string, a list of text items, or (older files) {content, success}.
function outputOf(output: unknown): { text: string; status: "completed" | "error" } {
  if (typeof output === "string") return { text: output, status: "completed" };
  if (Array.isArray(output)) return { text: parts(output).map((part) => asString(part.text) ?? "").join("\n"), status: "completed" };
  if (isObject(output)) return { text: asString(output.content) ?? toJson(output), status: output.success === false ? "error" : "completed" };
  return { text: "", status: "completed" };
}

type State = { thinking: string };

// A reasoning summary that no assistant message followed still belongs in the chat.
export function flushThinking(chat: ImportedChat, state: State, at?: string): void {
  if (state.thinking === "") return;
  chat.items.push({ kind: "message", role: "assistant", text: "", thinking: state.thinking, at });
  state.thinking = "";
}

function messageText(chat: ImportedChat, content: unknown): string {
  const texts: string[] = [];
  for (const part of parts(content)) {
    if (typeof part.text === "string") texts.push(part.text);
    else count(chat.skipped, "image");
  }
  return texts.join("\n");
}

// `state.thinking` collects reasoning summaries until the assistant message they belong to.
export function addResponseItem(chat: ImportedChat, state: State, payload: Rec, at?: string): void {
  const type = asString(payload.type);
  const addCall = (id: string | undefined, name: string, input: string) => {
    flushThinking(chat, state, at);
    chat.items.push({ kind: "call", id: id ?? `${name}-${chat.items.length}`, name, input, at });
  };

  if (type === "message") {
    const text = messageText(chat, payload.content);
    const role = asString(payload.role);
    if (role === "assistant") {
      chat.items.push({ kind: "message", role, text, at, ...(state.thinking && { thinking: state.thinking }) });
      state.thinking = "";
    } else if (role === "user" && !isInjected(text)) chat.items.push({ kind: "message", role, text, at });
    else chat.items.push({ kind: "message", role: "system", text, at });
  } else if (type === "reasoning") {
    const summary = parts(payload.summary).map((part) => asString(part.text) ?? "").join("\n");
    state.thinking += (state.thinking && summary ? "\n" : "") + summary;
  } else if (type === "function_call") addCall(asString(payload.call_id), asString(payload.name) ?? "unknown", asString(payload.arguments) ?? "{}");
  else if (type === "custom_tool_call") addCall(asString(payload.call_id), asString(payload.name) ?? "unknown", toJson({ input: payload.input }));
  else if (type === "local_shell_call") addCall(asString(payload.call_id) ?? asString(payload.id), "shell", toJson(payload.action));
  else if (type === "web_search_call") addCall(asString(payload.id), "web_search", toJson(payload.action));
  else if (type === "function_call_output" || type === "custom_tool_call_output") {
    const { text, status } = outputOf(payload.output);
    chat.items.push({ kind: "result", call: asString(payload.call_id) ?? "", status, output: text, at });
  } else countNamed(chat.skipped, type, "unknown item", "item");
}
