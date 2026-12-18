import { expect, test } from "bun:test";
import { wroteToolCallAsText } from "../../src/llm/text-calls.ts";
import type { ReplyContent } from "../../src/types.ts";

const claudeText = (text: string) => [{ type: "text", text, citations: null }] as ReplyContent;
const responsesText = (text: string) => [{ type: "message", content: [{ type: "output_text", text }] }] as unknown as ReplyContent;
const responsesCall = { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" } as unknown as ReplyContent[number];

test("each marker small models use is spotted, in either reply shape", () => {
  const markers = ["<tool_call>", "[TOOL_CALLS]", "<|python_tag|>"];
  for (const marker of markers) {
    const text = `Sure. ${marker}{"name":"read_file","arguments":{"path":"a"}}`;
    expect(wroteToolCallAsText(claudeText(text))).toBe(true);
    expect(wroteToolCallAsText(responsesText(text))).toBe(true);
  }
});

test("plain text and empty replies are not text calls", () => {
  expect(wroteToolCallAsText(claudeText("I will read the file next."))).toBe(false);
  expect(wroteToolCallAsText(responsesText("Use the <b> tag."))).toBe(false);
  expect(wroteToolCallAsText([])).toBe(false);
});

test("a reply that also made a real call is not flagged", () => {
  const content = [...responsesText("<tool_call> see below"), responsesCall] as ReplyContent;
  expect(wroteToolCallAsText(content)).toBe(false);
});
