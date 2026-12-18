import { expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import type { ReplyContent } from "../../src/types.ts";
import { redactedContent, replyCalls, replyText, replyThinking, withoutCallInput, withoutThinking } from "../../src/llm/content.ts";

const claude: Anthropic.ContentBlock[] = [
  { type: "thinking", thinking: "Plan.", signature: "sig==" },
  { type: "redacted_thinking", data: "opaque" },
  { type: "text", text: "First.", citations: null },
  { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.txt" }, caller: { type: "direct" } },
  { type: "text", text: "Second.", citations: null },
];

test("a Claude reply's text, joined with the separator given", () => {
  expect(replyText(claude)).toBe("First.Second.");
  expect(replyText(claude, "\n\n")).toBe("First.\n\nSecond.");
});

test("a Claude reply's calls are {id, name, input}", () => {
  expect(replyCalls(claude)).toEqual([{ id: "toolu_1", name: "read_file", input: { path: "a.txt" } }]);
});

test("a Claude reply's thinking leaves out redacted thinking", () => {
  expect(replyThinking(claude)).toBe("Plan.");
});

test("a reply with no blocks reads as empty", () => {
  expect(replyText([])).toBe("");
  expect(replyCalls([])).toEqual([]);
  expect(replyThinking([])).toBe("");
});

test("blanking one call's input drops thinking and leaves other blocks and calls alone", () => {
  const other: Anthropic.ContentBlock = { type: "tool_use", id: "toolu_2", name: "run_command", input: { command: "ls" }, caller: { type: "direct" } };

  const kept = withoutCallInput([...claude, other], "toolu_1");

  expect(kept).toEqual([
    claude[2]!,
    { type: "tool_use", id: "toolu_1", name: "read_file", input: {}, caller: { type: "direct" } },
    claude[4]!,
    other,
  ]);
});

test("a fully redacted reply keeps text with the replacement and calls with empty input", () => {
  expect(redactedContent(claude, "[redacted]")).toEqual([
    { type: "text", text: "[redacted]", citations: null },
    { type: "tool_use", id: "toolu_1", name: "read_file", input: {}, caller: { type: "direct" } },
    { type: "text", text: "[redacted]", citations: null },
  ]);
});

// An OpenAI Responses reply as the server returned it.
const responses: ReplyContent = [
  { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Plan." }], encrypted_content: "enc==" },
  { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "First.", annotations: [] }, { type: "refusal", refusal: "No." }] },
  { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}' },
  { type: "message", id: "msg_2", role: "assistant", content: [{ type: "output_text", text: "Second.", annotations: [] }] },
  { type: "web_search_call", id: "ws_1" },
];

test("a Responses reply reads the same way: text, calls and thinking", () => {
  expect(replyText(responses, "\n\n")).toBe("First.\n\nSecond.");
  expect(replyCalls(responses)).toEqual([{ id: "call_1", name: "read_file", input: { path: "a.txt" } }]);
  expect(replyThinking(responses)).toBe("Plan.");
});

test("a call whose arguments are not a JSON object keeps the text the model sent", () => {
  const call = (args: string): ReplyContent => [{ type: "function_call", call_id: "c", name: "read_file", arguments: args }];

  expect(replyCalls(call("{oops"))[0]!.input).toBe("{oops");
  expect(replyCalls(call("[1,2]"))[0]!.input).toBe("[1,2]");
  expect(replyCalls(call('"text"'))[0]!.input).toBe('"text"');
});

test("withoutThinking drops Claude thinking and Responses reasoning, and keeps the rest as stored", () => {
  expect(withoutThinking(claude)).toEqual([claude[2]!, claude[3]!, claude[4]!]);
  expect(withoutThinking(responses)).toEqual(responses.slice(1));
});

test("blanking a Responses call's arguments drops reasoning and leaves other items", () => {
  const kept = withoutCallInput(responses, "call_1");

  expect(kept).toEqual([responses[1]!, { ...responses[2]!, arguments: "{}" }, responses[3]!, responses[4]!]);
  expect(withoutCallInput(responses, "call_9")[1]).toBe(responses[2]!);
});

test("a fully redacted Responses reply keeps messages with replaced text and calls with empty arguments", () => {
  const redacted = redactedContent(responses, "[redacted]");

  expect(redacted).toEqual([
    { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "[redacted]", annotations: [] }, { type: "refusal", refusal: "[redacted]" }] },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "{}" },
    { type: "message", id: "msg_2", role: "assistant", content: [{ type: "output_text", text: "[redacted]", annotations: [] }] },
  ]);
});
