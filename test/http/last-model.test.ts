import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { lastModelFile } from "../../src/settings/last-model.ts";
import { threadEvents } from "../../src/store/events.ts";
import type { EventData, ModelInfo } from "../../src/types.ts";
import { startDesk } from "./server.ts";

const FAKE: ModelInfo = { id: "fake", name: "fake", contextWindow: 1000, efforts: ["low", "medium", "high"] };
const CLAUDE_B: ModelInfo = { id: "claude-b", name: "claude-b", contextWindow: 1000, efforts: ["low", "medium", "high"] };
const GPT: ModelInfo = { id: "gpt-x", name: "gpt-x", contextWindow: 1000, efforts: [], provider: "openai" };

let desk: ReturnType<typeof startDesk>;
let pickFile: string;

beforeEach(() => {
  desk = startDesk();
  pickFile = lastModelFile(desk.deps.settingsFile);
  listModels([FAKE, CLAUDE_B, GPT]);
});
afterEach(() => desk.stop());

function listModels(models: ModelInfo[]) {
  desk.deps.models = async () => models;
}

function saveSettings(defaults: object) {
  writeFileSync(desk.deps.settingsFile, JSON.stringify({ defaults }));
}

async function newThread(body: object = {}): Promise<{ id: string; created: EventData["thread.created"] }> {
  const res = await desk.api("/api/threads", body);
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  return { id, created: threadEvents(desk.db, id)[0]!.data as EventData["thread.created"] };
}

async function pickInChat(thread: string, model: string): Promise<number> {
  return (await desk.api(`/api/threads/${thread}/settings`, { model })).status;
}

async function effectiveModel(): Promise<string> {
  const answer = (await (await desk.api("/api/settings")).json()) as { effective: { defaults: { model: string } } };
  return answer.effective.defaults.model;
}

test("a model picked in a chat is what the next one-click New thread starts on, with that model's effort", async () => {
  saveSettings({ effort: "medium", efforts: { "claude-b": "low" } });
  const { id } = await newThread();
  expect(await pickInChat(id, "claude-b")).toBe(200);
  const { created } = await newThread();
  expect(created.model).toBe("claude-b");
  expect(created.effort).toBe("low");
  expect(created.provider).toBeUndefined();
  expect(await effectiveModel()).toBe("claude-b");
  expect(statSync(pickFile).mode & 0o777).toBe(0o600);
});

test("the New thread panel's pick, provider included, is what the next one-click starts on", async () => {
  await newThread({ model: "gpt-x", provider: "openai" });
  const { created } = await newThread();
  expect(created.model).toBe("gpt-x");
  expect(created.provider).toBe("openai");
});

test("with the switch off, new chats start on Settings' model, and the pick is kept for later", async () => {
  saveSettings({ followLastModel: false });
  await newThread({ model: "claude-b" });
  expect((await newThread()).created.model).toBe("fake");
  expect(await effectiveModel()).toBe("fake");
  saveSettings({ followLastModel: true });
  expect((await newThread()).created.model).toBe("claude-b");
});

test("a pick its provider no longer lists, or a list that doesn't answer, falls back to Settings' model", async () => {
  await newThread({ model: "gpt-x", provider: "openai" });
  listModels([FAKE, CLAUDE_B]);
  const providerGone = (await newThread()).created;
  expect(providerGone.model).toBe("fake");
  expect(providerGone.provider).toBeUndefined();

  const { id } = await newThread();
  await pickInChat(id, "claude-b");
  listModels([FAKE]);
  expect((await newThread()).created.model).toBe("fake");
  desk.deps.models = async () => Promise.reject(new Error("down"));
  expect((await newThread()).created.model).toBe("fake");
});

test("one click, an effort change, a refused switch, a side chat and a message record no pick", async () => {
  const { id } = await newThread();
  await desk.api(`/api/threads/${id}/settings`, { effort: "high" });
  expect(await pickInChat(id, "gpt-x")).toBe(409);
  await desk.api(`/api/threads/${id}/subtask`, { text: "look into it", clientId: "c1" });
  await desk.api(`/api/threads/${id}/messages`, { text: "hello", clientId: "c2" });
  expect(existsSync(pickFile)).toBe(false);
});
