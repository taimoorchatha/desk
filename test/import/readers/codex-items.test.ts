import { expect, test } from "bun:test";
import type { ImportedChat } from "../../../src/import/form.ts";
import { addResponseItem, flushThinking, isInjected } from "../../../src/import/readers/codex-items.ts";

function run(...payloads: Record<string, unknown>[]) {
  const chat: ImportedChat = { source: "codex", id: "s", items: [], skipped: {} };
  const state = { thinking: "" };
  for (const payload of payloads) addResponseItem(chat, state, payload);
  return { chat, state };
}

test("Codex's own context is told apart from what the owner typed", () => {
  expect(isInjected("  <environment_context>\n</environment_context>")).toBe(true);
  expect(isInjected("# AGENTS.md instructions for /work")).toBe(true);
  expect(isInjected("Fix the <environment_context> bug")).toBe(false);
});

test("a tool output is read from a string, a list of texts, or the older {content, success}", () => {
  const { chat } = run(
    { type: "function_call_output", call_id: "a", output: "plain" },
    { type: "function_call_output", call_id: "b", output: [{ type: "input_text", text: "one" }, { type: "input_text", text: "two" }] },
    { type: "custom_tool_call_output", call_id: "c", output: { content: "old", success: false } },
    { type: "function_call_output", call_id: "d" },
  );
  expect(chat.items.map((item) => (item.kind === "result" ? [item.call, item.status, item.output] : []))).toEqual([
    ["a", "completed", "plain"], ["b", "completed", "one\ntwo"], ["c", "error", "old"], ["d", "completed", ""],
  ]);
});

test("a reasoning summary waits for the next assistant message, or becomes its own note", () => {
  const first = run({ type: "reasoning", summary: [{ text: "a" }, { text: "b" }] }, { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] });
  expect(first.chat.items).toEqual([{ kind: "message", role: "assistant", text: "hi", at: undefined, thinking: "a\nb" }]);

  const last = run({ type: "reasoning", summary: [{ text: "left over" }] });
  flushThinking(last.chat, last.state);
  expect(last.chat.items).toEqual([{ kind: "message", role: "assistant", text: "", thinking: "left over", at: undefined }]);
});

test("a call with no id gets one, and an item of an unknown type is counted", () => {
  const { chat } = run({ type: "web_search_call", action: { query: "q" } }, { type: "brand_new" }, { type: "reasoning", encrypted_content: "x" });
  expect(chat.items).toEqual([{ kind: "call", id: "web_search-0", name: "web_search", input: '{"query":"q"}', at: undefined }]);
  expect(chat.skipped).toEqual({ "brand_new item": 1 });
});
