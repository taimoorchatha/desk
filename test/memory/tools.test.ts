// The memory tools on their own (docs/spec/memory.md, decision 7): remember and
// forget ask the owner with the note's exact text and no Always, and only the
// owner's switch for the chat's own folder lets a save skip the card.
import { afterAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { MEMORY_THREAD } from "../../src/memory/events.ts";
import { listMemories, saveMemory } from "../../src/memory/store.ts";
import { forgetTool, rememberTool } from "../../src/memory/tools.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { EventData, OwnerAsk, ToolCtx, ToolDef } from "../../src/types.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-memory-tools-")));
const repo = join(base, "repo");
const sub = join(repo, "pkg");
const other = join(base, "other");
for (const folder of [sub, other]) mkdirSync(folder, { recursive: true });
const savedHome = config.home;
config.home = join(base, "desk-home");
mkdirSync(config.home);
const permissionsFile = join(config.home, "permissions.json");
afterAll(() => {
  config.home = savedHome;
  rmSync(base, { recursive: true, force: true });
});

let db: Database;
const clock = createClock();
let asked: OwnerAsk[];
let answer: boolean;
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  asked = [];
  answer = true;
  rmSync(permissionsFile, { force: true });
});

function chat(thread: string, workspace: string, extra: Partial<EventData["thread.created"]> = {}) {
  const data = { title: thread.toUpperCase(), model: "claude-x", effort: "medium", system: "", workspace, ...extra };
  appendEvent(db, "node-a", clock, { thread, type: "thread.created", data });
}

function ctxFor(thread: string, workspace: string): ToolCtx {
  const ask = async (request: OwnerAsk) => (asked.push(request), answer);
  return { workspace, thread, call: "call-1", signal: new AbortController().signal, seen: new Map(), ask, log: { db, node: "node-a", clock } };
}

function run<T>(tool: ToolDef<T>, input: unknown, ctx: ToolCtx) {
  return tool.run(tool.parse(input), ctx);
}

const switchOn = (...folders: string[]) => writeFileSync(permissionsFile, JSON.stringify({ rules: [], memory: { saveWithoutAsking: folders } }));
const TEXT = "Tests run with `bun test`; never use port 4141.";

test("remember asks with the full text, once, and an allowed save is reviewed and credited to the chat", async () => {
  chat("t1", repo);
  const result = await run(rememberTool, { text: TEXT }, ctxFor("t1", repo));
  expect(asked).toEqual([{ tool: "remember", reason: `Save this memory for chats in ${repo}? New chats will read it, word for word.`, summary: TEXT, once: true }]);
  const [memory] = listMemories(db);
  expect(memory).toMatchObject({ text: TEXT, scope: { folder: repo }, reviewed: true, by: { thread: "t1", call: "call-1", model: "claude-x", asked: "card" } });
  expect(result).toEqual({ output: `Saved as ${memory!.id} for chats in ${repo}. New chats will see it; this chat already has it.` });
});

test("a save for every chat says so on the card", async () => {
  chat("t1", repo);
  await run(rememberTool, { text: TEXT, scope: "owner" }, ctxFor("t1", repo));
  expect(asked[0]!.reason).toBe("Save this memory for every chat? New chats will read it, word for word.");
  expect(listMemories(db)[0]!.scope).toBe("owner");
});

test("a save is credited to the model the chat runs on now", async () => {
  chat("t1", repo);
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.model_changed", data: { model: "claude-y" } });
  await run(rememberTool, { text: TEXT }, ctxFor("t1", repo));
  expect(listMemories(db)[0]!.by).toMatchObject({ model: "claude-y" });
});

test("a save the owner doesn't allow writes nothing", async () => {
  chat("t1", repo);
  answer = false;
  expect(await run(rememberTool, { text: TEXT }, ctxFor("t1", repo))).toEqual({ output: "The owner didn't save this.", isError: true });
  expect(threadEvents(db, MEMORY_THREAD)).toEqual([]);
});

test("a secret or an over-long note is refused before any card", async () => {
  chat("t1", repo);
  const secret = await run(rememberTool, { text: "The deploy key is AKIAIOSFODNN7EXAMPLE." }, ctxFor("t1", repo));
  expect(secret).toMatchObject({ isError: true, output: expect.stringContaining("desk never saves secrets in memory") });
  const long = await run(rememberTool, { text: "x".repeat(501) }, ctxFor("t1", repo));
  expect(long).toEqual({ output: "A memory is at most 500 characters; this is 501.", isError: true });
  expect(asked).toEqual([]);
  expect(threadEvents(db, MEMORY_THREAD)).toEqual([]);
});

test("the owner's switch for the chat's own folder saves without a card, unreviewed", async () => {
  chat("t1", repo);
  switchOn(repo);
  const result = await run(rememberTool, { text: TEXT }, ctxFor("t1", repo));
  expect(asked).toEqual([]);
  const [memory] = listMemories(db);
  expect(memory).toMatchObject({ reviewed: false, by: { asked: "rule" } });
  expect(result.output).toStartWith(`Saved as ${memory!.id} for chats in ${repo}, without asking`);
});

test("the switch never covers every chat, a folder inside the listed one, or a chat pinned to ask always", async () => {
  switchOn(repo);
  chat("t1", repo);
  await run(rememberTool, { text: TEXT, scope: "owner" }, ctxFor("t1", repo));
  chat("t2", sub);
  await run(rememberTool, { text: TEXT }, ctxFor("t2", sub));
  chat("t3", repo, { memory: { ids: [], unreviewed: 0, askAlways: true } });
  await run(rememberTool, { text: TEXT }, ctxFor("t3", repo));
  expect(asked.map((ask) => ask.tool)).toEqual(["remember", "remember", "remember"]);
  expect(listMemories(db).map((memory) => memory.reviewed)).toEqual([true, true, true]);
});

test("forget asks with the note's full text, once, and records which chat's call forgot it", async () => {
  chat("t1", sub);
  const { memory } = saveMemory(db, "node-a", clock, { text: TEXT, scope: { folder: repo }, by: { owner: true }, reviewed: true }) as { memory: { id: string } };
  const result = await run(forgetTool, { id: memory.id }, ctxFor("t1", sub));
  expect(asked).toEqual([{ tool: "forget", reason: `Forget this memory for chats in ${repo}? New chats won't see it; you can restore it in Settings → Memory.`, summary: TEXT, once: true }]);
  expect(result.output).toBe(`Forgot ${memory.id}. New chats won't see it; the owner can restore it in Settings → Memory.`);
  expect(threadEvents(db, MEMORY_THREAD).at(-1)!.data).toEqual({ id: memory.id, by: { thread: "t1", call: "call-1" } });
});

test("forget asks even where the owner's switch saves without asking, and a no forgets nothing", async () => {
  switchOn(repo);
  chat("t1", repo);
  const { memory } = saveMemory(db, "node-a", clock, { text: TEXT, scope: { folder: repo }, by: { owner: true }, reviewed: true }) as { memory: { id: string } };
  answer = false;
  expect(await run(forgetTool, { id: memory.id }, ctxFor("t1", repo))).toEqual({ output: "The owner didn't forget this.", isError: true });
  expect(asked).toHaveLength(1);
  expect(listMemories(db)[0]!.forgotten).toBe(false);
});

test("forget can't reach another folder's memory, and shows no card for it", async () => {
  chat("t1", other);
  const { memory } = saveMemory(db, "node-a", clock, { text: TEXT, scope: { folder: repo }, by: { owner: true }, reviewed: true }) as { memory: { id: string } };
  const result = await run(forgetTool, { id: memory.id }, ctxFor("t1", other));
  expect(result).toEqual({ output: `No memory with the id ${memory.id} is saved for this chat's folder.`, isError: true });
  expect(asked).toEqual([]);
  expect(listMemories(db)[0]!.forgotten).toBe(false);
});

test("without the event log or a way to ask, neither tool changes anything", async () => {
  chat("t1", repo);
  const bare: ToolCtx = { workspace: repo, thread: "t1", signal: new AbortController().signal, seen: new Map() };
  expect(await run(rememberTool, { text: TEXT }, bare)).toEqual({ output: "Memories can't be changed from here.", isError: true });
  expect(await run(forgetTool, { id: "mem-000000" }, bare)).toEqual({ output: "Memories can't be changed from here.", isError: true });
});
