import { afterEach, expect, test } from "bun:test";
import { LlmError } from "../../../src/llm/error.ts";
import type { Endpoint } from "../../../src/llm/endpoints.ts";
import { createResponsesStream, type ResponsesOptions } from "../../../src/llm/openai/stream.ts";
import type { LlmEvent, LlmRequest } from "../../../src/types.ts";
import { type FakeReply, recorded, startFakeServer } from "./fake-server.ts";

let fake: ReturnType<typeof startFakeServer>;
const started: (typeof fake)[] = [];
afterEach(() => started.splice(0).forEach((server) => server.stop()));

const request: LlmRequest = { provider: "ollama", model: "gpt-6-astra", effort: "high", system: "Be brief.", messages: [{ role: "user", content: "Hi" }], tools: [], maxTokens: 1000 };

function streamFrom(replies: FakeReply[], extra: Partial<ResponsesOptions> = {}) {
  fake = startFakeServer(replies);
  started.push(fake);
  const endpoint: Endpoint = { id: "ollama", name: "Ollama", kind: "ollama", baseUrl: fake.baseUrl };
  const profile = { systemRole: "system" as const, sendsStore: true, sendsInclude: false };
  return createResponsesStream({ endpoint, profile, apiKey: () => undefined, facts: () => ({ efforts: [] }), ...extra });
}
const run = (stream: ReturnType<typeof streamFrom>, req = request, signal = new AbortController().signal) => {
  const events: LlmEvent[] = [];
  return stream(req, (event) => events.push(event), signal).then((result) => ({ result, events }));
};

test("text streams live, and the stored reply is the completed response's output as it came", async () => {
  const { result, events } = await run(streamFrom([recorded("text-reply")]));

  expect(events).toEqual([{ type: "text", delta: "Hel" }, { type: "text", delta: "lo." }]);
  const completed = JSON.parse(recorded("text-reply").body.split("event: response.completed\ndata: ")[1]!.split("\n")[0]!);
  expect(result.content).toEqual(completed.response.output);
  expect(result).toMatchObject({ provider: "ollama", model: "gpt-6-astra", stopReason: "end_turn" });
  expect(fake.received[0]!.path).toBe("/v1/responses");
});

test("usage buckets are disjoint: cached and cache-written tokens leave the input count", async () => {
  const { result } = await run(streamFrom([recorded("tool-call")]));

  expect(result.usage).toEqual({ input: 12, output: 30, cacheRead: 100, cacheWrite: 8 });
});

test("a call gives tool_use, with the reasoning item kept encrypted and untouched", async () => {
  const { result } = await run(streamFrom([recorded("tool-call")]));

  expect(result.stopReason).toBe("tool_use");
  expect(result.content.map((item) => item.type)).toEqual(["reasoning", "function_call"]);
  expect(result.content[0]).toMatchObject({ encrypted_content: "gAAAA==" });
});

test("a server that sends the completed output empty gets the finished items, in order", async () => {
  const stream = recorded("tool-call").body.replace(/"output":\[.*?\],"usage"/, '"output":[],"usage"');
  const { result } = await run(streamFrom([{ body: stream }]));

  expect(result.content.map((item) => item.type)).toEqual(["reasoning", "function_call"]);
});

test("incomplete maps to max_tokens or refusal, and a refusal part to refusal", async () => {
  const incomplete = (reason: string) => ({ body: recorded("text-reply").body.replaceAll("response.completed", "response.incomplete").replace('"status":"completed","model"', `"status":"incomplete","incomplete_details":{"reason":"${reason}"},"model"`) });
  const refusal = { body: recorded("text-reply").body.replaceAll('"type":"output_text","text":"Hello."', '"type":"refusal","refusal":"No."') };

  expect((await run(streamFrom([incomplete("max_output_tokens")]))).result.stopReason).toBe("max_tokens");
  expect((await run(streamFrom([incomplete("content_filter")]))).result.stopReason).toBe("refusal");
  expect((await run(streamFrom([refusal]))).result.stopReason).toBe("refusal");
});

test("a call with no id, or one already used in the request, fails the reply", async () => {
  const noId = { body: recorded("tool-call").body.replaceAll('"call_id":"call_abc"', '"call_id":""') };
  const used = recorded("tool-call");
  const earlier: LlmRequest = { ...request, messages: [{ role: "assistant", content: [{ type: "function_call", call_id: "call_abc", name: "x", arguments: "{}" }] }] };

  expect(run(streamFrom([noId]))).rejects.toThrow("sent a tool call with no id");
  expect(run(streamFrom([used]), earlier)).rejects.toThrow("an id it had already used (call_abc)");
});

test("a stream that ends early or a failed event is an LlmError, retryable only for passing trouble", async () => {
  const early = recorded("text-reply").body.split("event: response.completed")[0]!;
  const failed = (code: string) => ({ body: `event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"${code}","message":"nope"}}}\n\n` });
  const caught = async (reply: FakeReply) => (await run(streamFrom([reply])).catch((err) => err)) as LlmError;

  expect(await caught({ body: early })).toMatchObject({ retryable: true, message: "Ollama ended the reply before it was complete." });
  expect(await caught(failed("server_error"))).toMatchObject({ retryable: true });
  expect(await caught(failed("invalid_prompt"))).toMatchObject({ retryable: false });
  expect(await caught({ status: 429, headers: { "retry-after": "3" }, body: '{"error":{"message":"slow"}}' })).toMatchObject({ retryable: true, retryAfterMs: 3000 });
});

test("the key goes only where it may, and a server that wants none gets none", async () => {
  await run(streamFrom([recorded("text-reply")], { apiKey: () => "sk-local" }));
  expect(fake.received[0]!.hasAuthorization).toBe(true);

  // A plain-http address on another machine never gets a key, whatever is saved.
  const sent: Record<string, string>[] = [];
  const lan: Endpoint = { id: "x", name: "X", kind: "other", baseUrl: "http://192.168.1.50:8000/v1" };
  const fetchIt = async (_url: string, init: RequestInit) => (sent.push(init.headers as Record<string, string>), new Response("", { status: 500 }));
  await run(streamFrom([], { endpoint: lan, apiKey: () => "sk-lan", fetch: fetchIt })).catch(() => {});

  expect(sent.length).toBe(1);
  expect(sent[0]!.authorization).toBeUndefined();
});

test("a server that isn't running is a retryable Can't reach, and Stop is not an error of ours", async () => {
  const stream = streamFrom([recorded("text-reply")], { endpoint: { id: "ollama", name: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:9/v1" } });
  expect(await run(stream).catch((err) => err)).toMatchObject({ retryable: true, message: "Can't reach Ollama at 127.0.0.1:9. Is it running?" });

  const stopped = new AbortController();
  stopped.abort();
  expect(await run(streamFrom([recorded("text-reply")]), request, stopped.signal).catch((err) => err.name)).toBe("AbortError");
});
