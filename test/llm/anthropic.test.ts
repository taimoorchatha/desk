import { describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { createAnthropicLlm } from "../../src/llm/anthropic.ts";
import type { LlmEvent, LlmRequest } from "../../src/types.ts";

const request: LlmRequest = {
  model: "claude-opus-5-5",
  effort: "high",
  system: "Be brief.",
  messages: [{ role: "user", content: "Hi" }],
  tools: [],
  maxTokens: 64000,
};

function sse(events: object[]): string {
  return events.map((e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

function messageEvents(stopReason: string): object[] {
  const message = {
    id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [],
    stop_reason: null, stop_sequence: null, stop_details: null, container: null,
    usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 },
  };
  return [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-abc" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "", citations: null } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hel" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 42 } },
    { type: "message_stop" },
  ];
}

// A client whose fetch answers from canned bodies and records what was sent.
function fakeClient(body: string, contentType: string) {
  const sent: { url: string; body: any }[] = [];
  const fetch = async (input: any, init?: RequestInit) => {
    sent.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(body, { headers: { "content-type": contentType } });
  };
  const client = new Anthropic({ apiKey: "test-key", fetch: fetch as any, maxRetries: 0 });
  return { client, sent };
}

async function run(stopReason: string) {
  const { client, sent } = fakeClient(sse(messageEvents(stopReason)), "text/event-stream");
  const events: LlmEvent[] = [];
  const result = await createAnthropicLlm(client).stream(request, (e) => events.push(e), new AbortController().signal);
  return { result, events, sent };
}

describe("createAnthropicLlm", () => {
  test("sends adaptive thinking, effort and caching, and no sampling parameters", async () => {
    const { sent } = await run("end_turn");
    const body = sent[0]!.body;

    expect(sent[0]!.url).toEndWith("/v1/messages");
    expect(body.stream).toBe(true);
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.max_tokens).toBe(64000);
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config).toEqual({ effort: "high" });
    expect(body.cache_control).toEqual({ type: "ephemeral" });
    expect(body.system).toEqual([{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }]);
    expect(body.messages).toEqual(request.messages);
    for (const banned of ["temperature", "top_p", "top_k"]) expect(body).not.toHaveProperty(banned);
  });

  test("sends the request's tools unchanged", async () => {
    const tools = [{ name: "read_file", description: "Read a file.", input_schema: { type: "object" as const } }];
    const { client, sent } = fakeClient(sse(messageEvents("end_turn")), "text/event-stream");

    await createAnthropicLlm(client).stream({ ...request, tools }, () => {}, new AbortController().signal);

    expect(sent[0]!.body.tools).toEqual(tools);
  });

  test("emits text deltas only, not thinking", async () => {
    const { events } = await run("end_turn");

    expect(events).toEqual([
      { type: "text", delta: "Hel" },
      { type: "text", delta: "lo" },
    ]);
  });

  test("returns the content unchanged, thinking block included, and maps usage", async () => {
    const { result } = await run("end_turn");

    expect(JSON.parse(JSON.stringify(result.content))).toEqual([
      { type: "thinking", thinking: "hmm", signature: "sig-abc" },
      { type: "text", text: "Hello", citations: null },
    ]);
    expect(result.model).toBe("claude-opus-5-5");
    expect(result.stopReason).toBe("end_turn");
    expect(result.usage).toEqual({ input: 12, output: 42, cacheRead: 100, cacheWrite: 7 });
  });

  test("a refusal returns normally", async () => {
    const { result } = await run("refusal");

    expect(result.stopReason).toBe("refusal");
  });

  test("an aborted signal rejects", async () => {
    const { client } = fakeClient(sse(messageEvents("end_turn")), "text/event-stream");
    const controller = new AbortController();
    controller.abort();

    const pending = createAnthropicLlm(client).stream(request, () => {}, controller.signal);

    await expect(pending).rejects.toBeInstanceOf(Anthropic.APIUserAbortError);
  });

  test("lists models with their context window", async () => {
    const page = {
      data: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5", max_input_tokens: 1_000_000 }],
      has_more: false, first_id: "claude-opus-5-5", last_id: "claude-opus-5-5",
    };
    const { client, sent } = fakeClient(JSON.stringify(page), "application/json");

    const models = await createAnthropicLlm(client).listModels();

    expect(new URL(sent[0]!.url).pathname).toBe("/v1/models");
    expect(models).toEqual([{ id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1_000_000 }]);
  });
});
