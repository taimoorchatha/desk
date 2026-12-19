// The Anthropic adapter's side of compaction (docs/spec/compaction.md,
// decision 14), against canned API answers in the shape of the "Compaction on
// demand" page. No real API call is made.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { createAnthropicLlm } from "../../src/llm/anthropic.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { LlmError } from "../../src/llm/error.ts";
import { COMPACTION_BETA, EFFORT_MESSAGES_BETA } from "../../src/llm/models.ts";
import type { LlmRequest } from "../../src/types.ts";
import { fakeApi, GOOD_KEY, useFakeHome } from "./fake-api.ts";

const block = { type: "compaction", content: "Summary of the conversation: a recipe app.", signature: "EuYBCkQY..." };

const request: LlmRequest = {
  model: "claude-opus-5-5",
  effort: "high",
  system: "Be brief.",
  messages: [
    { role: "user", content: "Name the entities." },
    { role: "assistant", content: "Recipe, Ingredient, Step." },
    { role: "user", content: "Now the fields." },
  ],
  tools: [{ name: "read_file", description: "Read a file.", input_schema: { type: "object" } }],
  maxTokens: 64000,
};

function compactionAnswer(fields: object = {}) {
  return {
    id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5",
    content: [block], stop_reason: "compaction", stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0, iterations: [{ type: "compaction", input_tokens: 144, output_tokens: 276, cache_read_input_tokens: 100, cache_creation_input_tokens: 3 }] },
    ...fields,
  };
}

// A client whose fetch answers with one canned body and records what was sent.
function fakeClient(body: string, contentType = "application/json") {
  const sent: { url: string; body: any; headers: Headers }[] = [];
  const fetch = async (input: any, init?: RequestInit) => {
    sent.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init?.headers) });
    return new Response(body, { headers: { "content-type": contentType } });
  };
  const client = new Anthropic({ apiKey: "test-key", fetch: fetch as any, maxRetries: 0 });
  return { client, sent };
}

const signal = () => new AbortController().signal;

describe("compact", () => {
  test("sends the chat's usual body with compaction, 16,000 tokens and the beta, unstreamed", async () => {
    const { client, sent } = fakeClient(JSON.stringify(compactionAnswer()));

    await createAnthropicLlm(client).compact!(request, "Keep every field name.", signal());

    const body = sent[0]!.body;
    expect(new URL(sent[0]!.url).pathname).toBe("/v1/messages");
    expect(sent[0]!.headers.get("anthropic-beta")).toBe(COMPACTION_BETA);
    expect(body.compaction).toEqual({ type: "summarize", instructions: "Keep every field name." });
    expect(body.max_tokens).toBe(16000);
    expect(body.stream).toBeUndefined();
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.system).toEqual([{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }]);
    expect(body.messages).toEqual(request.messages);
    expect(body.tools).toEqual(request.tools);
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config).toEqual({ effort: "high" });
    for (const banned of ["context_management", "stop_sequences", "tool_choice", "betas"]) expect(body).not.toHaveProperty(banned);
  });

  test("blank instructions are left out, so the API's own prompt writes the summary", async () => {
    const { client, sent } = fakeClient(JSON.stringify(compactionAnswer()));

    await createAnthropicLlm(client).compact!(request, "  ", signal());

    expect(sent[0]!.body.compaction).toEqual({ type: "summarize" });
  });

  test("names the effort beta too when the request carries an effort message", async () => {
    const effortMessage = { role: "system" as const, content: [] as [], output_config: { effort: "low" as const } };
    const { client, sent } = fakeClient(JSON.stringify(compactionAnswer()));

    await createAnthropicLlm(client).compact!({ ...request, messages: [...request.messages, effortMessage] }, "", signal());

    expect(sent[0]!.headers.get("anthropic-beta")).toBe(`${EFFORT_MESSAGES_BETA},${COMPACTION_BETA}`);
  });

  test("compacting again names the beta once", async () => {
    const messages = [{ role: "assistant" as const, content: [block] }, ...request.messages.slice(1)] as LlmRequest["messages"];
    const { client, sent } = fakeClient(JSON.stringify(compactionAnswer()));

    await createAnthropicLlm(client).compact!({ ...request, messages }, "", signal());

    expect(sent[0]!.headers.get("anthropic-beta")).toBe(COMPACTION_BETA);
  });

  test("returns the block exactly as the API sent it, and usage summed over the iterations", async () => {
    const iterations = [
      { type: "message", input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      { type: "compaction", input_tokens: 144, output_tokens: 276, cache_read_input_tokens: 100, cache_creation_input_tokens: 3 },
    ];
    const answer = compactionAnswer({ usage: { input_tokens: 0, output_tokens: 0, iterations } });
    const { client } = fakeClient(JSON.stringify(answer));

    const result = await createAnthropicLlm(client).compact!(request, "", signal());

    expect(JSON.parse(JSON.stringify(result.content))).toEqual([block]);
    expect(result.stopReason).toBe("compaction");
    expect(result.usage).toEqual({ input: 154, output: 277, cacheRead: 100, cacheWrite: 3 });
  });

  test("no summary comes back as empty content with the call's stop reason, still billed", async () => {
    const usage = { input_tokens: 0, output_tokens: 0, iterations: [{ type: "compaction", input_tokens: 500, output_tokens: 16000 }] };
    const { client } = fakeClient(JSON.stringify(compactionAnswer({ content: [], stop_reason: "max_tokens", usage })));

    const result = await createAnthropicLlm(client).compact!(request, "", signal());

    expect(result.content).toEqual([]);
    expect(result.stopReason).toBe("max_tokens");
    expect(result.usage).toEqual({ input: 500, output: 16000, cacheRead: 0, cacheWrite: 0 });
  });

  test("usage without iterations is read from the top level", async () => {
    const usage = { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, iterations: null };
    const { client } = fakeClient(JSON.stringify(compactionAnswer({ usage })));

    const result = await createAnthropicLlm(client).compact!(request, "", signal());

    expect(result.usage).toEqual({ input: 7, output: 2, cacheRead: 5, cacheWrite: 1 });
  });

  test("an aborted signal rejects", async () => {
    const { client } = fakeClient(JSON.stringify(compactionAnswer()));
    const controller = new AbortController();
    controller.abort();

    const pending = createAnthropicLlm(client).compact!(request, "", controller.signal);

    await expect(pending).rejects.toBeInstanceOf(Anthropic.APIUserAbortError);
  });
});

describe("stream with a compaction block", () => {
  function streamed() {
    const message = { id: "msg_2", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    const events = [
      { type: "message_start", message },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  }

  test("names the compaction beta only on a request whose messages carry a block", async () => {
    const compacted = [{ role: "assistant" as const, content: [block] }, { role: "user" as const, content: "Go on." }] as LlmRequest["messages"];
    const { client, sent } = fakeClient(streamed(), "text/event-stream");
    const llm = createAnthropicLlm(client);

    await llm.stream(request, () => {}, signal());
    await llm.stream({ ...request, messages: compacted }, () => {}, signal());

    expect(sent[0]!.headers.get("anthropic-beta")).toBeNull();
    expect(sent[1]!.headers.get("anthropic-beta")).toBe(COMPACTION_BETA);
    expect(sent[1]!.body.messages[0]).toEqual({ role: "assistant", content: [block] });
  });
});

describe("the connection routes compact", () => {
  let home: ReturnType<typeof useFakeHome>;
  beforeEach(() => {
    home = useFakeHome();
  });
  afterEach(() => home.restore());

  // Answers the model list, so the key connects, and every message call with a block.
  function apiFetch() {
    const urls: string[] = [];
    const fetch = async (input: any) => {
      const url = new URL(String(input));
      urls.push(url.pathname);
      if (url.pathname === "/v1/models") return Response.json({ data: [{ type: "model", id: "claude-opus-5-5", display_name: "Opus", max_input_tokens: 1 }], has_more: false });
      return Response.json(compactionAnswer());
    };
    return { fetch: fetch as any, urls };
  }

  test("an Anthropic chat's compaction goes to the Anthropic adapter", async () => {
    const api = apiFetch();
    const c = createConnection({ home: home.home, env: { ANTHROPIC_API_KEY: GOOD_KEY }, forceFake: false, fetch: api.fetch });
    await c.connect({ renews: false });

    const result = await c.llm.compact!(request, "", signal());

    expect(api.urls.at(-1)).toBe("/v1/messages");
    expect(JSON.parse(JSON.stringify(result.content))).toEqual([block]);
  });

  test("a chat on another provider is refused without asking anyone", async () => {
    const api = apiFetch();
    const c = createConnection({ home: home.home, env: { ANTHROPIC_API_KEY: GOOD_KEY }, forceFake: false, fetch: api.fetch });
    await c.connect({ renews: false });
    const asked = api.urls.length;

    const error = await c.llm.compact!({ ...request, provider: "ollama" }, "", signal()).catch((e) => e);

    expect(error).toBeInstanceOf(LlmError);
    expect(error.retryable).toBe(false);
    expect(api.urls.length).toBe(asked);
  });

  // The canned fake's block carries a signature the API never issued, so
  // storing it would break the chat once a real key works again.
  test("under DESK_LLM=fake it is refused, and the API is never asked", async () => {
    const api = apiFetch();
    const c = createConnection({ home: home.home, env: { ANTHROPIC_API_KEY: GOOD_KEY }, forceFake: true, fetch: api.fetch });
    await c.connect({ renews: false });

    const error = await c.llm.compact!(request, "", signal()).catch((e) => e);

    expect(error).toBeInstanceOf(LlmError);
    expect(error.retryable).toBe(false);
    expect(error.message).toBe("No working Anthropic key, so this chat can't be compacted on demand.");
    expect(api.urls).toEqual([]);
  });

  test("with no working key it is refused, and /v1/messages is never asked", async () => {
    const api = fakeApi();
    const c = createConnection({ home: home.home, env: { ANTHROPIC_API_KEY: "sk-ant-expired" }, forceFake: false, fetch: api.fetch });
    await c.connect({ renews: false });
    expect(c.status().llm).toBe("fake");
    const asked = api.keysSeen.length;

    const error = await c.llm.compact!(request, "", signal()).catch((e) => e);

    expect(error).toBeInstanceOf(LlmError);
    expect(error.retryable).toBe(false);
    expect(api.keysSeen.length).toBe(asked);
  });
});
