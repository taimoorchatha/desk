import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import type { HttpDeps } from "../../src/http/routes.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { YOLO_DEFAULTS } from "../../src/permissions/rules.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";
import { startDesk } from "./server.ts";

// An empty home, so the owner's own ~/.claude/skills never reach the prompts of these chats.
const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-awareness-home-")));
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = fakeHome;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});

let desk: ReturnType<typeof startDesk>;

beforeEach(() => {
  desk = startDesk();
});

afterEach(() => desk.stop());

async function newChat(): Promise<{ id: string; created: EventData["thread.created"] }> {
  const res = await desk.api("/api/threads", {});
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  return { id, created: threadEvents(desk.db, id)[0]!.data as EventData["thread.created"] };
}

function saveSettings(settings: unknown) {
  writeFileSync((desk.deps as HttpDeps).settingsFile!, JSON.stringify(settings));
}

test("a new chat's system prompt names desk, its model, price and folder, its features, then the owner's prompt", async () => {
  const { created } = await newChat();
  const lines = created.system.split("\n");
  expect(lines[0]).toStartWith("You are a chat in desk");
  expect(lines[1]).toBe("You run on fake (canned) (fake) from Anthropic. Price: price unknown.");
  expect(lines[2]).toBe(`This chat started in the folder ${desk.deps.defaults.workspace}.`);
  expect(created.system).toContain("\n- Branches: ");
  expect(created.system).toContain("\n- Side questions: ");
  expect(created.system).toEndWith("\n\nBe brief.");
});

test("a package the owner turned off leaves its line out of new chats, and an older chat keeps its prompt", async () => {
  const older = await newChat();
  saveSettings({ disabledPackages: ["tangents"], defaults: { system: "Be kind." } });
  const { created } = await newChat();
  expect(created.system).not.toContain("Side questions");
  expect(created.system).toContain("\n- Branches: ");
  expect(created.system).toEndWith("\n\nBe kind.");
  expect(threadEvents(desk.db, older.id)[0]!.data).toEqual(older.created);
  expect(older.created.system).toContain("Side questions");
});

test("the owner can turn the block off, and a new chat's prompt is then theirs alone", async () => {
  saveSettings({ awareness: false, defaults: { system: "Only this." } });
  const { id } = await newChat();
  expect(threadEvents(desk.db, id)[0]!.data).toMatchObject({ system: "Only this." });
  desk.deps.models = async () => [{ id: "claude-haiku-4-5", name: "Claude Haiku 4.5", contextWindow: 1000, efforts: [] }];
  expect((await desk.api(`/api/threads/${id}/settings`, { model: "claude-haiku-4-5" })).status).toBe(200);
  expect(threadEvents(desk.db, id).map((event) => event.type)).toEqual(["thread.created", "thread.model_changed"]);
});

// As /api/yolo decides it: off in permissions.json, or no sandbox, means no YOLO.
test("a new chat hears of YOLO only while the owner can turn it on", async () => {
  expect((await newChat()).created.system).toContain("\n- YOLO: ");
  (desk.deps as HttpDeps).yoloSetting = () => ({ ...YOLO_DEFAULTS, available: false });
  expect((await newChat()).created.system).not.toContain("YOLO");
  (desk.deps as HttpDeps).yoloSetting = () => YOLO_DEFAULTS;
  const saved = config.unsandboxed;
  config.unsandboxed = true;
  try {
    expect((await newChat()).created.system).not.toContain("YOLO");
  } finally {
    config.unsandboxed = saved;
  }
});

test("switching the model appends one note naming it, which the next request carries after the owner's message", async () => {
  desk.deps.models = async () => [
    { id: "fake", name: "fake (canned)", contextWindow: 1000, efforts: [] },
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", contextWindow: 1000, efforts: [] },
  ];
  const { id } = await newChat();
  expect((await desk.api(`/api/threads/${id}/settings`, { model: "claude-haiku-4-5" })).status).toBe(200);
  expect((await desk.api(`/api/threads/${id}/settings`, { model: "claude-haiku-4-5" })).status).toBe(200);
  const note = "The owner switched this chat's model. From here on: You run on Claude Haiku 4.5 (claude-haiku-4-5) from Anthropic. Price: $1 in and $5 out per million tokens (estimated).";
  const later = threadEvents(desk.db, id).slice(1).map((event) => [event.type, event.data]);
  expect(later).toEqual([["thread.model_changed", { model: "claude-haiku-4-5" }], ["msg.system", { text: note }]]);

  appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: id, type: "msg.user", data: { text: "hi", clientId: "c1" } });
  const request = buildRequest(threadEvents(desk.db, id), { maxTokens: 1000 });
  expect(request.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }, { type: "text", text: note }] }]);
});
