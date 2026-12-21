// Suggested memories' routes (docs/spec/observational-memory.md, decision
// 10): the list grouped by chat, Keep, Dismiss, promote "never", the
// observations route's keepable lines and count, and the folder switch's
// save when a pass is published. All behind the guard.
import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { listMemories } from "../../src/memory/store.ts";
import { appendEvent } from "../../src/store/events.ts";
import type { ServerFrame, StoredEvent } from "../../src/types.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
afterEach(() => desk.stop());

const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
const text = (value: string) => [{ type: "text" as const, text: value, citations: null }];

const NOTES = [
  "Date: 2026-12-19",
  "- (14:03) [medium] Ran the tests. (lasting, from a tool)",
  "- (14:04) [high] Always run bun test before committing. (lasting, owner)",
  "Current task: fix the tests.",
].join("\n");

function start(options: Parameters<typeof startDesk>[0] = {}) {
  desk = startDesk(options);
  const append = (thread: string, type: string, data: unknown, parent?: string): StoredEvent => appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type, data, parent });
  function chat(thread: string, title: string) {
    append(thread, "thread.created", { title, model: "fake", effort: "medium", system: "Be brief.", workspace: desk.deps.defaults.workspace, tools: [] });
    const asked = append(thread, "msg.user", { text: "hi", clientId: thread });
    append(thread, "msg.assistant", { executionId: "e1", model: "fake", content: text("hello"), stopReason: "end_turn", usage }, asked.id);
    return (lines: string) => append(thread, "om.observed", { from: null, through: asked.id, model: "fake", content: text(lines), usage, tokens: 100 });
  }
  return { chat };
}

const get = async (path: string) => {
  const res = await desk.api(path);
  return { status: res.status, body: res.ok ? await res.json() : await res.text() };
};
const post = async (path: string, body: unknown) => {
  const res = await desk.api(path, body);
  return { status: res.status, body: res.ok ? await res.json() : await res.text() };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("the list groups waiting suggestions by chat, newest chat first, the owner's words first", async () => {
  const { chat } = start();
  const older = chat("t1", "Fix tests")(NOTES);
  const newer = chat("t2", "Docs")("- (15:00) [high] Always write British English. (lasting, owner)");

  const { status, body } = await get("/api/memory/suggested");

  expect(status).toBe(200);
  expect(body.promote).toBe("ask");
  expect(body.chats.map((each: { thread: string; title: string; folder: string }) => [each.thread, each.title, each.folder])).toEqual([
    ["t2", "Docs", desk.deps.defaults.workspace],
    ["t1", "Fix tests", desk.deps.defaults.workspace],
  ]);
  expect(body.chats[1].suggestions).toEqual([
    { observed: older.id, line: 3, raw: "- (14:04) [high] Always run bun test before committing. (lasting, owner)", text: "Always run bun test before committing.", tag: "owner", thread: "t1", at: older.at },
    { observed: older.id, line: 2, raw: "- (14:03) [medium] Ran the tests. (lasting, from a tool)", text: "Ran the tests.", tag: "from a tool", thread: "t1", at: older.at },
  ]);
  expect(body.chats[0].suggestions[0].observed).toBe(newer.id);
});

test("Keep saves a reviewed memory, publishes it and leaves the list; Dismiss hides one", async () => {
  const { chat } = start();
  const pass = chat("t1", "Fix tests")(NOTES);
  const frames: ServerFrame[] = [];
  desk.bus.subscribe((frame) => frames.push(frame));

  const kept = await post("/api/memory/suggested/keep", { observed: pass.id, line: 3, scope: { folder: desk.deps.defaults.workspace } });
  const dismissed = await post("/api/memory/suggested/dismiss", { observed: pass.id, line: 2 });

  expect(kept.status).toBe(200);
  expect(kept.body).toMatchObject({ text: "Always run bun test before committing.", reviewed: true, by: { thread: "t1", observed: pass.id, line: 3, asked: "suggested" } });
  expect(dismissed).toEqual({ status: 200, body: { ok: true } });
  const published = frames.flatMap((frame) => (frame.type === "event" ? [frame.event.type] : []));
  expect(published).toEqual(["memory.saved", "om.suggestion_dismissed"]);
  expect((await get("/api/memory/suggested")).body.chats).toEqual([]);
});

test("Keep and Dismiss refuse a bad body, an unknown pass, a secret and a line already kept", async () => {
  const { chat } = start();
  const pass = chat("t1", "Fix tests")(NOTES);

  expect((await post("/api/memory/suggested/keep", { observed: pass.id, line: 3, scope: { folder: "relative" } })).status).toBe(400);
  expect((await post("/api/memory/suggested/dismiss", { observed: pass.id })).status).toBe(400);
  expect((await post("/api/memory/suggested/keep", { observed: "nope", line: 1, scope: "owner" })).status).toBe(409);
  const secret = await post("/api/memory/suggested/keep", { observed: pass.id, line: 3, scope: "owner", text: "key AKIAIOSFODNN7EXAMPLE" });
  expect([secret.status, secret.body]).toEqual([409, expect.stringContaining("secret")]);
  expect((await post("/api/memory/suggested/keep", { observed: pass.id, line: 3, scope: "owner" })).status).toBe(200);
  expect((await post("/api/memory/suggested/keep", { observed: pass.id, line: 3, scope: "owner" })).body).toBe("This line is already kept.");
  expect(listMemories(desk.db)).toHaveLength(1);
});

test("promote never suggests nothing, in the list or the meter's count", async () => {
  const { chat } = start();
  chat("t1", "Fix tests")(NOTES);
  writeFileSync(desk.deps.settingsFile, JSON.stringify({ observational: { promote: "never" } }));

  expect((await get("/api/memory/suggested")).body).toEqual({ promote: "never", chats: [] });
  expect((await get("/api/threads/t1/observations")).body.suggested).toBe(0);
});

test("the observations route lists the chat's keepable lines, its count of suggestions and its folder", async () => {
  const { chat } = start();
  const pass = chat("t1", "Fix tests")(NOTES);
  await post("/api/memory/suggested/dismiss", { observed: pass.id, line: 2 });

  const { body } = await get("/api/threads/t1/observations");

  expect(body.keepable.map((line: { line: number; raw: string; dismissed: boolean }) => [line.line, line.dismissed])).toEqual([
    [2, true],
    [3, false],
  ]);
  expect(body.suggested).toBe(1);
  expect(body.folder).toBe(desk.deps.defaults.workspace);
});

test("with the folder switch on, a published pass's lines are saved at once, unreviewed, and published", async () => {
  const { chat } = start();
  const permissions = join(dirname(desk.deps.settingsFile), "permissions.json");
  writeFileSync(permissions, JSON.stringify({ rules: [], memory: { saveWithoutAsking: [desk.deps.defaults.workspace] } }));
  const frames: ServerFrame[] = [];
  desk.bus.subscribe((frame) => frames.push(frame));

  const pass = chat("t1", "Fix tests")(NOTES);
  desk.bus.publish({ type: "event", event: pass });
  await settle();

  expect(listMemories(desk.db).map((memory) => [memory.text, memory.reviewed, memory.by])).toEqual([
    ["Ran the tests.", false, { thread: "t1", observed: pass.id, line: 2, asked: "rule" }],
    ["Always run bun test before committing.", false, { thread: "t1", observed: pass.id, line: 3, asked: "rule" }],
  ]);
  expect(frames.filter((frame) => frame.type === "event" && frame.event.type === "memory.saved")).toHaveLength(2);
  expect((await get("/api/memory/suggested")).body.chats).toEqual([]);
});

test("with promote never, the switch saves nothing either", async () => {
  const { chat } = start();
  writeFileSync(join(dirname(desk.deps.settingsFile), "permissions.json"), JSON.stringify({ rules: [], memory: { saveWithoutAsking: [desk.deps.defaults.workspace] } }));
  writeFileSync(desk.deps.settingsFile, JSON.stringify({ observational: { promote: "never" } }));

  desk.bus.publish({ type: "event", event: chat("t1", "Fix tests")(NOTES) });
  await settle();

  expect(listMemories(desk.db)).toEqual([]);
});

test("with the observe package off, the switch saves nothing either", async () => {
  const { chat } = start();
  writeFileSync(join(dirname(desk.deps.settingsFile), "permissions.json"), JSON.stringify({ rules: [], memory: { saveWithoutAsking: [desk.deps.defaults.workspace] } }));
  writeFileSync(desk.deps.settingsFile, JSON.stringify({ disabledPackages: ["observe"] }));

  desk.bus.publish({ type: "event", event: chat("t1", "Fix tests")(NOTES) });
  await settle();

  expect(listMemories(desk.db)).toEqual([]);
});

test("every suggested route needs a session", async () => {
  start({ signedIn: false });

  expect((await desk.api("/api/memory/suggested")).status).toBe(401);
  expect((await desk.api("/api/memory/suggested/keep", { observed: "x", line: 1, scope: "owner" })).status).toBe(401);
  expect((await desk.api("/api/memory/suggested/dismiss", { observed: "x", line: 1 })).status).toBe(401);
});
