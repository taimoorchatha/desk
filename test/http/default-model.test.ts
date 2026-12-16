import { afterEach, beforeEach, expect, test } from "bun:test";
import { threadEvents } from "../../src/store/events.ts";
import type { EventData, ModelInfo } from "../../src/types.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;

beforeEach(() => {
  desk = startDesk();
});

afterEach(() => {
  desk.stop();
});

function listed(...ids: string[]): ModelInfo[] {
  return ids.map((id) => ({ id, name: id, contextWindow: 1000, efforts: [] }));
}

async function modelOfNewThread(body: unknown = {}): Promise<string> {
  const res = await desk.api("/api/threads", body);
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  return (threadEvents(desk.db, id)[0]!.data as EventData["thread.created"]).model;
}

test("a bare new thread gets the first listed model when the default isn't listed", async () => {
  desk.deps.defaults.model = "claude-opus-5-5";
  expect(await modelOfNewThread()).toBe("fake");
});

test("a listed default is kept", async () => {
  desk.deps.defaults.model = "claude-b";
  desk.deps.models = async () => listed("claude-a", "claude-b");
  expect(await modelOfNewThread()).toBe("claude-b");
});

test("a model the body names is kept as it is", async () => {
  desk.deps.defaults.model = "claude-opus-5-5";
  expect(await modelOfNewThread({ model: "claude-other" })).toBe("claude-other");
});

test("with no models listed, or no list at all, the default stays", async () => {
  desk.deps.defaults.model = "claude-opus-5-5";
  desk.deps.models = async () => [];
  expect(await modelOfNewThread()).toBe("claude-opus-5-5");
  desk.deps.models = async () => {
    throw new Error("offline");
  };
  expect(await modelOfNewThread()).toBe("claude-opus-5-5");
});

test("a model list that never answers keeps the default, without waiting for it", async () => {
  desk.deps.defaults.model = "claude-opus-5-5";
  desk.deps.models = () => new Promise<ModelInfo[]>(() => {});
  const started = performance.now();
  expect(await modelOfNewThread()).toBe("claude-opus-5-5");
  expect(performance.now() - started).toBeLessThan(3000);
}, 5000);
