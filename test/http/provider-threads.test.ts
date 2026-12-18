// A new chat is pinned to a provider, and its model changes only within it
// (docs/spec/providers.md, decision 3).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeSettings } from "../../src/settings/file.ts";
import { threadEvents } from "../../src/store/events.ts";
import type { EventData, ModelInfo } from "../../src/types.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;

const claude: ModelInfo = { id: "claude-a", name: "A", contextWindow: 1000, efforts: ["low", "high"] };
const llama: ModelInfo = { id: "llama", name: "Llama", contextWindow: 1000, efforts: ["medium"], provider: "ollama" };
const gpt: ModelInfo = { id: "gpt-6-astra", name: "GPT", contextWindow: 1000, efforts: ["high"], provider: "openai" };

beforeEach(() => {
  desk = startDesk();
  desk.deps.defaults.model = "claude-a";
  desk.deps.models = async () => [claude, llama, gpt];
});
afterEach(() => desk.stop());

async function newThread(body: unknown = {}) {
  const res = await desk.api("/api/threads", body);
  if (!res.ok) return { status: res.status, text: await res.text() };
  const { id } = (await res.json()) as { id: string };
  return { status: res.status, id, created: threadEvents(desk.db, id)[0]!.data as EventData["thread.created"] };
}

test("a thread named for a provider is pinned to it, with its model's effort", async () => {
  const made = await newThread({ provider: "ollama", model: "llama" });

  expect(made.created).toMatchObject({ provider: "ollama", model: "llama", effort: "medium" });
});

test("a provider that doesn't list the model, or lists nothing, is a 400", async () => {
  expect(await newThread({ provider: "ollama", model: "gpt-6-astra" })).toEqual({ status: 400, text: "ollama doesn't list gpt-6-astra." });
  expect((await newThread({ provider: "vllm" })).status).toBe(400);
});

test("with no provider named, the model's provider is found, and Anthropic's is left out", async () => {
  expect((await newThread({ model: "llama" })).created!.provider).toBe("ollama");
  const claudeChat = (await newThread({ model: "claude-a" })).created!;

  expect("provider" in claudeChat).toBe(false);
  expect("provider" in (await newThread({ provider: "anthropic" })).created!).toBe(false);
});

test("the default model with an effort, on an Anthropic default, waits for no list", async () => {
  desk.deps.models = () => new Promise<ModelInfo[]>(() => {});

  expect((await newThread({ model: "claude-a", effort: "low" })).status).toBe(200);
});

test("a slow list never pins a chat to Anthropic with another provider's model", async () => {
  writeSettings(desk.deps.settingsFile!, { defaults: { provider: "ollama", model: "llama" } });
  desk.deps.models = async () => {
    throw new Error("slow");
  };

  expect((await newThread()).created).toMatchObject({ provider: "ollama", model: "llama" });
  expect((await newThread({ model: "qwen3", effort: "low" })).text).toBe("The model list didn't answer; try again.");
  expect((await newThread({ provider: "openai" })).status).toBe(400);
  expect((await newThread({ provider: "openai", model: "gpt-6-astra" })).created).toMatchObject({ provider: "openai", model: "gpt-6-astra" });
});

test("the panel's body, a model only an endpoint lists with an effort, finds that endpoint", async () => {
  expect((await newThread({ model: "llama", effort: "medium" })).created).toMatchObject({ provider: "ollama", model: "llama", effort: "medium" });
});

test("the default provider's first model starts a bare thread, and a provider that is down doesn't stop one", async () => {
  writeSettings(desk.deps.settingsFile!, { defaults: { provider: "ollama", model: "gone" } });
  expect((await newThread()).created).toMatchObject({ provider: "ollama", model: "llama" });

  writeSettings(desk.deps.settingsFile!, { defaults: { provider: "vllm" } });
  expect((await newThread()).created).toMatchObject({ model: "claude-a" });
});

test("a thread's model changes within its provider only", async () => {
  desk.deps.models = async () => [claude, llama, { ...llama, id: "llama-2" }, gpt];
  const { id } = await newThread({ provider: "ollama", model: "llama" });
  const change = (model: string) => desk.api(`/api/threads/${id}/settings`, { model });

  const refused = await change("gpt-6-astra");
  expect(refused.status).toBe(409);
  expect(await refused.text()).toBe("Start a new chat to use openai.");
  expect((await change("claude-a")).status).toBe(409);
  expect((await change("llama-2")).status).toBe(200);
  expect((await change("not-listed")).status).toBe(200);
  expect(threadEvents(desk.db, id!).filter((event) => event.type === "thread.model_changed").map((event) => event.data)).toEqual([{ model: "llama-2" }, { model: "not-listed" }]);
});
