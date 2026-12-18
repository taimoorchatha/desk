// The same request to the same chat gives the same bytes, whatever the model
// list does in between (invariant 3).
import { expect, test } from "bun:test";
import { createOpenAiProvider } from "../../../src/llm/openai/provider.ts";
import type { LlmRequest } from "../../../src/types.ts";

const done = { type: "response.completed", response: { model: "gpt-oss", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] } };
const endpoints = [{ id: "ollama", name: "Ollama", kind: "ollama" as const, baseUrl: "http://127.0.0.1:11434/v1" }];
const request: LlmRequest = { provider: "ollama", model: "gpt-oss", effort: "high", system: "s", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 64000 };

function setup() {
  const sent: string[] = [];
  const state = { listDown: false };
  const fetchIt = async (url: string, init: RequestInit) => {
    const isListRead = url.endsWith("/models") || url.endsWith("/api/show");
    if (state.listDown && isListRead) throw new Error("down");
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "gpt-oss" }] });
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["tools", "thinking"], thinking: { values: ["low", "high"] }, model_info: { "gptoss.context_length": 131072 } });
    sent.push(String(init.body));
    return new Response(`event: response.completed\ndata: ${JSON.stringify(done)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  };
  const provider = createOpenAiProvider({ endpoints: () => endpoints, keyFor: () => undefined, fetch: fetchIt });
  const send = () => provider.stream(request, () => {}, new AbortController().signal);
  return { provider, send, sent, state };
}

test("a model list read, a Refresh or a failed list between two requests does not change the second request's bytes", async () => {
  const { provider, send, sent, state } = setup();

  await send();
  await provider.listModels();
  await send();
  provider.refresh();
  state.listDown = true;
  await provider.listModels();
  await send();

  expect(JSON.parse(sent[0]!).reasoning).toEqual({ effort: "high" });
  expect(sent[1]).toBe(sent[0]!);
  expect(sent[2]).toBe(sent[0]!);
});

test("the first request waits for the list, so it carries the same facts as every later one", async () => {
  const { send, sent } = setup();

  await send();

  expect(JSON.parse(sent[0]!).reasoning).toEqual({ effort: "high" });
});
