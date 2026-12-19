// Invariant 3 across a screenshot (docs/spec/browser.md, BR7): a result's
// image goes into the request from the stored event alone, the same bytes
// every time, and appending after it only adds to the end.
import { expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { PROFILES } from "../../src/llm/openai/profiles.ts";
import { toResponsesBody } from "../../src/llm/openai/request.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { ReplyContent, ToolImage } from "../../src/types.ts";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const image: ToolImage = { mediaType: "image/jpeg", data: "/9j/4AAQSkZJRg==", width: 1280, height: 800 };
const shotCall: Anthropic.ContentBlock = { type: "tool_use", id: "toolu_1", name: "browser_screenshot", input: {}, caller: { type: "direct" } };
const answer: Anthropic.ContentBlock = { type: "text", text: "A heading.", citations: null };
const responsesCall = { type: "function_call", id: "fc_1", call_id: "toolu_1", name: "browser_screenshot", arguments: "{}", status: "completed" };
const responsesAnswer = { type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "A heading.", annotations: [] }] };

// One screenshot step and its answer; `more` then adds a second exchange.
function thread(provider: string | undefined, call: object, reply: object) {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const append = (type: string, data: unknown, parent?: string) => appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
  const respond = (executionId: string, content: object[], parent: string) =>
    append("msg.assistant", { executionId, model: "m", content: content as ReplyContent, stopReason: "end_turn", usage }, parent);
  append("thread.created", { title: "T", model: "m", effort: "high", system: "Be brief.", ...(provider ? { provider } : {}) });
  const first = append("msg.user", { text: "Screenshot it", clientId: "c1" });
  append("execution.started", { executionId: "e1" });
  const step = respond("e1", [call], first.id);
  append("tool.ended", { executionId: "e1", callId: "toolu_1", status: "completed", output: "Screenshot of the page.", ms: 1, images: [image] });
  respond("e1", [reply], step.id);
  append("execution.ended", { executionId: "e1", outcome: "done" });
  function more() {
    const next = append("msg.user", { text: "Again", clientId: "c2" });
    append("execution.started", { executionId: "e2" });
    respond("e2", [reply], next.id);
    append("execution.ended", { executionId: "e2", outcome: "done" });
  }
  return { events: () => threadEvents(db, "t1"), more };
}

test("on Anthropic, an image result is the text then a base64 image block, the same bytes every time", () => {
  const chat = thread(undefined, shotCall, answer);
  const bytes = JSON.stringify(buildRequest(chat.events(), { maxTokens: 64000 }).messages[2]);

  expect(bytes).toBe(
    '{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":[' +
      '{"type":"text","text":"Screenshot of the page."},' +
      '{"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"/9j/4AAQSkZJRg=="}}]}]}',
  );
  expect(JSON.stringify(buildRequest(chat.events(), { maxTokens: 64000 }).messages[2])).toBe(bytes);
});

test("on Anthropic, the request after a screenshot starts with the one before it", () => {
  const chat = thread(undefined, shotCall, answer);
  const before = JSON.stringify(buildRequest(chat.events(), { maxTokens: 64000 }).messages).slice(0, -1);

  chat.more();

  expect(JSON.stringify(buildRequest(chat.events(), { maxTokens: 64000 }).messages).startsWith(before)).toBe(true);
});

// The Responses mapping sends a result's text only: desk takes no image input
// on endpoints yet (docs/spec/providers.md, "Images"), so the image is left out.
test("on the OpenAI Responses profile, an image result sends its text only, and stays a prefix", () => {
  const chat = thread("openai", responsesCall, responsesAnswer);
  const facts = { efforts: [] };
  const inputOf = () => toResponsesBody(buildRequest(chat.events(), { maxTokens: 64000 }), PROFILES.openai, facts).body.input as object[];
  const before = inputOf();

  expect(JSON.stringify(before[3])).toBe('{"type":"function_call_output","call_id":"toolu_1","output":"Screenshot of the page."}');
  chat.more();
  expect(JSON.stringify(inputOf()).startsWith(JSON.stringify(before).slice(0, -1))).toBe(true);
});
