// A chat on an endpoint pins its model's facts in its log, so whatever the
// server's model list does later, its requests keep their bytes (invariant 3).
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forkPrefix } from "../../../src/branches/view.ts";
import { createBus } from "../../../src/bus.ts";
import { createOpenAiProvider } from "../../../src/llm/openai/provider.ts";
import { createReplies } from "../../../src/loop/reply.ts";
import { conversationOrder } from "../../../src/loop/request.ts";
import { createClock } from "../../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../../src/permissions/limits.ts";
import { migrate, openDb } from "../../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../../src/store/events.ts";
import type { LlmRequest } from "../../../src/types.ts";
import type { Endpoint } from "../../../src/llm/endpoints.ts";

const done = { type: "response.completed", response: { model: "gpt-oss", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] } };
const endpoints = [
  { id: "ollama", name: "Ollama", kind: "ollama" as const, baseUrl: "http://127.0.0.1:11434/v1" },
  { id: "openai", name: "OpenAI", kind: "openai" as const, baseUrl: "https://api.openai.com/v1" },
];
// None of these servers takes a key or a sign-in.
const noSignIn = { hasCredential: () => false, credentialFor: async () => undefined, signInAddress: "https://api.openai.com/v1" };
const request: LlmRequest = { provider: "ollama", model: "gpt-oss", effort: "high", system: "s", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 64000 };

// The server's list says what state.thinking says, and every body sent to /responses is kept.
function server() {
  const sent: Record<string, unknown>[] = [];
  const state = { thinking: true, listDown: false, showDown: false };
  const fetchIt = async (url: string, init: RequestInit) => {
    const isListRead = url.endsWith("/models") || url.endsWith("/api/show");
    if (state.listDown && isListRead) throw new Error("down");
    if (state.showDown && url.endsWith("/api/show")) return new Response("busy loading another model", { status: 500 });
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "gpt-oss" }] });
    const thinking = state.thinking ? { capabilities: ["tools", "thinking"], thinking: { values: ["low", "high"] } } : { capabilities: ["tools"] };
    if (url.endsWith("/api/show")) return Response.json({ ...thinking, model_info: { "gptoss.context_length": 131072 } });
    sent.push(JSON.parse(String(init.body)));
    return new Response(`event: response.completed\ndata: ${JSON.stringify(done)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  };
  const keyFor = (endpoint: Endpoint) => (endpoint.baseUrl.includes("openai.com") ? "sk-test" : undefined);
  const start = () => createOpenAiProvider({ ...noSignIn, endpoints: () => endpoints, hasCredential: (e) => keyFor(e) !== undefined, credentialFor: async (e) => keyFor(e), fetch: fetchIt });
  return { start, sent, state };
}

test("a list that changes across a restart doesn't change the chat's next request: request 1 is a prefix of request 2", async () => {
  const { start, sent, state } = server();
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-facts-")));
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data: { title: "T", model: "gpt-oss", effort: "high", system: "s", workspace, tools: [], provider: "ollama" } });
  async function reply(text: string) {
    const provider = start(); // a fresh desk: nothing is kept in memory from the last reply
    const replies = createReplies({ db, node: "node-a", clock, llm: provider, bus: createBus(), maxTokens: 1000, limits: () => DEFAULT_LIMITS });
    appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text, clientId: text } });
    replies.start("t1");
    while (replies.isRunning("t1")) await Bun.sleep(2);
  }

  await reply("first");
  state.thinking = false;
  await reply("second");

  const [first, second] = sent.map(({ input, ...rest }) => ({ input: JSON.stringify(input), rest }));
  expect(first!.rest.reasoning).toEqual({ effort: "high" });
  expect(second!.rest).toEqual(first!.rest);
  expect(second!.input.startsWith(first!.input.slice(0, -1))).toBe(true);
  const pins = threadEvents(db, "t1").filter((event) => event.type === "thread.model_facts");
  expect(pins.map((event) => event.data)).toEqual([{ model: "gpt-oss", efforts: ["low", "high"] }]);
  // A branch inherits the pin, so its requests start with the same bytes too.
  const log = threadEvents(db, "t1");
  expect(forkPrefix(log, conversationOrder(log).at(-1)!.id, log.at(-1)!.id).map((event) => event.type)).toContain("thread.model_facts");
});

test("the facts come from the list, or OpenAI's table; a list that can't be read gives none to pin", async () => {
  const { start, state } = server();
  const provider = start();

  expect(await provider.modelFacts("ollama", "gpt-oss")).toEqual({ efforts: ["low", "high"] });
  expect(await provider.modelFacts("openai", "gpt-6-luna")).toEqual({ efforts: ["low", "medium", "high", "xhigh", "max"], maxOutput: 128_000 });
  provider.refresh();
  state.listDown = true;
  expect(provider.modelFacts("ollama", "gpt-oss")).rejects.toThrow("desk couldn't read what Ollama says about gpt-oss");
});

test("a request is built from the facts it carries, never from the list", async () => {
  const { start, sent } = server();
  const provider = start();

  await provider.stream(request, () => {}, new AbortController().signal);
  await provider.stream({ ...request, facts: { efforts: ["high"], maxOutput: 500 } }, () => {}, new AbortController().signal);

  expect(sent[0]!.reasoning).toBeUndefined();
  expect([sent[1]!.reasoning, sent[1]!.max_output_tokens]).toEqual([{ effort: "high" }, 500]);
});

test("a server whose list gives ids only has no facts to read, so its list is never asked and a down list fails nothing", async () => {
  const asked: string[] = [];
  const fetchIt = async (url: string) => (asked.push(url), new Response("busy", { status: 503 }));
  const vllm = { id: "vllm", name: "vLLM", kind: "vllm" as const, baseUrl: "http://127.0.0.1:8000/v1" };
  const provider = createOpenAiProvider({ ...noSignIn, endpoints: () => [vllm], fetch: fetchIt });

  expect(await provider.modelFacts("vllm", "qwen3")).toEqual({ efforts: [] });
  expect(asked).toEqual([]);
});

test("a model Ollama couldn't describe pins nothing, and the next try asks again without a Refresh", async () => {
  const { start, state } = server();
  const provider = start();
  state.showDown = true;
  await provider.listModels(); // the list itself was read, with gpt-oss described as unknown

  await expect(provider.modelFacts("ollama", "gpt-oss")).rejects.toThrow("desk couldn't read what Ollama says about gpt-oss");
  state.showDown = false;
  expect(await provider.modelFacts("ollama", "gpt-oss")).toEqual({ efforts: ["low", "high"] });
});

test("a model missing from a list that was read pins nothing, and the next try reads the list again", async () => {
  const models: unknown[] = [];
  const lmstudio = { id: "lmstudio", name: "LM Studio", kind: "lmstudio" as const, baseUrl: "http://127.0.0.1:1234/v1" };
  const provider = createOpenAiProvider({ ...noSignIn, endpoints: () => [lmstudio], fetch: async () => Response.json({ models }) });

  await expect(provider.modelFacts("lmstudio", "qwen3")).rejects.toThrow("desk couldn't read what LM Studio says about qwen3");
  models.push({ key: "qwen3", capabilities: { reasoning: { allowed_options: ["low", "high"] } } });
  expect(await provider.modelFacts("lmstudio", "qwen3")).toEqual({ efforts: ["low", "high"] });
});
