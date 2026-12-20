// The owner's memory routes (docs/spec/memory.md, "Routes"; observational-
// memory.md, decision 9): list, add, edit, review, forget, restore, purge,
// tell and the without-asking switch, all behind the guard.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { savesWithoutAsking } from "../../src/memory/consent.ts";
import { branchView } from "../../src/branches/view.ts";
import { MEMORY_THREAD } from "../../src/memory/events.ts";
import { listMemories, memoriesFor, saveMemory } from "../../src/memory/store.ts";
import { appendEvent, eventsOfTypes, threadEvents } from "../../src/store/events.ts";
import type { EventData, ServerFrame } from "../../src/types.ts";
import { memoryChanges } from "../../src/web/packages/memory/activity.tsx";
import { createStore } from "../../src/web/store.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
beforeAll(() => {
  desk = startDesk();
});
afterAll(() => desk.stop());

const permissionsFile = () => join(dirname(desk.deps.settingsFile), "permissions.json");

async function json(path: string, body?: unknown) {
  const res = await desk.api(path, body);
  return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
}

function folder(name: string): string {
  const path = join(desk.deps.defaults.workspace, name);
  mkdirSync(path, { recursive: true });
  return path;
}

async function add(text: string, scope: unknown = "owner") {
  const res = await json("/api/memory", { text, scope });
  if (res.status !== 200) throw new Error(res.body);
  return res.body as { id: string };
}

async function listed(id: string) {
  const { body } = await json("/api/memory");
  return body.memories.find((memory: { id: string }) => memory.id === id);
}

// A chat whose system prompt pinned these memories, as the index section writes it.
function chatPinning(id: string, ids: string[]): string {
  const data: EventData["thread.created"] = { title: `Chat ${id}`, model: "fake", effort: "medium", system: "Be brief.", memory: { ids, unreviewed: 0 } };
  appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: id, type: "thread.created", data });
  return id;
}

test("every memory route needs a session", async () => {
  const signedOut = startDesk({ signedIn: false });
  try {
    expect((await signedOut.api("/api/memory")).status).toBe(401);
    const posts = ["/api/memory", "/api/memory/without-asking", ...["edit", "review", "forget", "restore", "purge", "tell"].map((action) => `/api/memory/mem-000000/${action}`)];
    for (const path of posts) expect((await signedOut.api(path, { text: "x", scope: "owner", folder: "/tmp", on: true })).status).toBe(401);
    expect(listMemories(signedOut.db)).toEqual([]);
    expect(existsSync(join(dirname(signedOut.deps.settingsFile), "permissions.json"))).toBe(false);
  } finally {
    signedOut.stop();
  }
});

test("the owner adds a memory, reviewed, for every chat or for a folder's real path", async () => {
  const repo = folder("add");
  const link = join(desk.deps.defaults.workspace, "add-link");
  symlinkSync(repo, link);
  const everyChat = await add("Answer in British English.");
  expect(everyChat).toMatchObject({ text: "Answer in British English.", scope: "owner", by: { owner: true }, reviewed: true, forgotten: false });
  const forFolder = await add("Tests run with bun test.", { folder: link });
  expect(forFolder).toMatchObject({ scope: { folder: repo }, reviewed: true });
  expect(memoriesFor(desk.db, repo).map((memory) => memory.id)).toContain(forFolder.id);
  expect(await listed(forFolder.id)).toMatchObject({ text: "Tests run with bun test.", chats: [] });
});

test("add and edit refuse a secret, text over 500 characters, and a bad body", async () => {
  const secret = await json("/api/memory", { text: "key AKIAIOSFODNN7EXAMPLE", scope: "owner" });
  expect(secret.status).toBe(409);
  expect(secret.body).toContain("desk never saves secrets in memory");
  // G508 promises a tester that a key refused here is nowhere in the log.
  const anthropicKey = "sk-ant-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5";
  const anthropic = await json("/api/memory", { text: `key ${anthropicKey}`, scope: "owner" });
  expect(anthropic.status).toBe(409);
  expect(anthropic.body).toContain("(anthropic key)");
  const rows = desk.db.query<{ raw: string }, []>("SELECT raw FROM events").all();
  expect(rows.filter((row) => row.raw.includes(anthropicKey) || row.raw.includes("AKIAIOSFODNN7EXAMPLE"))).toEqual([]);
  expect((await json("/api/memory", { text: "x".repeat(501), scope: "owner" })).status).toBe(409);
  expect((await json("/api/memory", { text: "Relative.", scope: { folder: "code/desk" } })).status).toBe(400);
  expect((await json("/api/memory", { text: "No scope." })).status).toBe(400);

  const memory = await add("Use tabs.");
  const edit = await json(`/api/memory/${memory.id}/edit`, { text: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----" });
  expect(edit.status).toBe(409);
  expect((await listed(memory.id)).text).toBe("Use tabs.");
});

test("edit, review, forget and restore change one memory, and an unknown id is 404", async () => {
  const repo = folder("changes");
  const unreviewed = saveMemory(desk.db, desk.deps.node, desk.deps.clock, {
    text: "Run lint first.",
    scope: { folder: repo },
    by: { thread: "t-x", call: "c1", model: "fake", asked: "rule" },
    reviewed: false,
  });
  if ("refused" in unreviewed) throw new Error(unreviewed.refused);
  const id = unreviewed.memory.id;

  expect((await json(`/api/memory/${id}/review`, {})).body).toMatchObject({ id, reviewed: true });
  expect((await json(`/api/memory/${id}/review`, {})).status).toBe(409);
  expect((await json(`/api/memory/${id}/edit`, { text: "Run lint, then tests." })).body).toMatchObject({ text: "Run lint, then tests." });
  expect((await json(`/api/memory/${id}/forget`, {})).body).toMatchObject({ forgotten: true });
  expect(memoriesFor(desk.db, repo).map((memory) => memory.id)).not.toContain(id);
  expect((await json(`/api/memory/${id}/forget`, {})).status).toBe(409);
  expect((await json(`/api/memory/${id}/restore`, {})).body).toMatchObject({ forgotten: false });
  expect(memoriesFor(desk.db, repo).map((memory) => memory.id)).toContain(id);

  const forgotten = eventsOfTypes(desk.db, ["memory.forgotten"], MEMORY_THREAD).at(-1)!.data;
  expect(forgotten).toEqual({ id, by: "owner" });
  for (const action of ["edit", "review", "forget", "restore", "purge", "tell"]) {
    expect((await json(`/api/memory/mem-ffffff/${action}`, { text: "x" })).status).toBe(404);
  }
});

test("the list names the chats that pinned each memory", async () => {
  const memory = await add("Prefers short replies.");
  chatPinning("t-pin-1", [memory.id]);
  chatPinning("t-pin-2", ["mem-other", memory.id]);
  expect((await listed(memory.id)).chats).toEqual([
    { id: "t-pin-1", title: "Chat t-pin-1" },
    { id: "t-pin-2", title: "Chat t-pin-2" },
  ]);
});

// G509's list is read when Settings opens, but the handler is synchronous, so
// while it runs every other chat's request waits. Each thread.created carries
// a system prompt and tools (about 29 KB), and the list must not parse them all
// or copy each memory's list of chats once per chat.
test("the list of pinning chats stays fast with thousands of chats", async () => {
  // Its own desk, so the other tests don't carry 4,000 chats.
  const many = startDesk();
  try {
    const ids = ["Fast 1.", "Fast 2."].map((text) => {
      const saved = saveMemory(many.db, many.deps.node, many.deps.clock, { text, scope: "owner", by: { owner: true }, reviewed: true });
      if ("refused" in saved) throw new Error(saved.refused);
      return saved.memory.id;
    });
    const system = "x".repeat(29_000);
    many.db.transaction(() => {
      for (let i = 0; i < 4000; i++) {
        const data: EventData["thread.created"] = { title: `Many ${i}`, model: "fake", effort: "medium", system, memory: { ids, unreviewed: 0 } };
        appendEvent(many.db, many.deps.node, many.deps.clock, { thread: `t-many-${i}`, type: "thread.created", data });
      }
    })();
    const started = performance.now();
    const { memories } = await (await many.api("/api/memory")).json();
    const took = performance.now() - started;
    expect(memories[0].chats).toHaveLength(4000);
    expect(memories[0].chats[3999]).toEqual({ id: "t-many-3999", title: "Many 3999" });
    // About 0.2 s on a loaded Mac; 2.2 s when every thread.created was parsed.
    expect(took).toBeLessThan(1000);
  } finally {
    many.stop();
  }
});

test("Tell them appends one shown note to each chat that pinned a forgotten memory, once, and starts no reply (G509)", async () => {
  const memory = await add("Never push to main.");
  const first = chatPinning("t-tell-1", [memory.id]);
  const second = chatPinning("t-tell-2", [memory.id]);
  const unrelated = chatPinning("t-tell-3", []);
  expect((await json(`/api/memory/${memory.id}/tell`, {})).status).toBe(409);

  await json(`/api/memory/${memory.id}/forget`, {});
  desk.running.add(second);
  expect((await json(`/api/memory/${memory.id}/tell`, {})).status).toBe(409);
  expect(threadEvents(desk.db, first).map((event) => event.type)).toEqual(["thread.created"]);
  desk.running.delete(second);

  const started = desk.started.length;
  expect((await json(`/api/memory/${memory.id}/tell`, {})).body).toEqual({ told: [first, second] });
  const note = { text: `The owner forgot the memory ${memory.id}; don't rely on it.`, shown: true };
  for (const thread of [first, second]) expect(threadEvents(desk.db, thread).at(-1)).toMatchObject({ type: "msg.system", data: note });
  expect(threadEvents(desk.db, unrelated)).toHaveLength(1);
  expect(desk.started.length).toBe(started);

  expect((await json(`/api/memory/${memory.id}/tell`, {})).body).toEqual({ told: [] });
  expect(eventsOfTypes(desk.db, ["msg.system"], first)).toHaveLength(1);
});

// Edit, Retry, Branch from here and /subtask fork a thread whose system prompt
// is its root's, pinned line included, so each needs the note in its own view.
test("Tell them reaches every branch of a pinning chat, and never adds a note a branch inherited", async () => {
  const memory = await add("Release on Fridays.");
  const root = chatPinning("t-tell-root", [memory.id]);
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const exchange = (text: string, executionId: string) => {
    const ask = appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: root, type: "msg.user", data: { text, clientId: text } });
    appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: root, type: "execution.started", data: { executionId } });
    const content = [{ type: "text", text: "ok", citations: null }];
    const data = { executionId, model: "fake", content, stopReason: "end_turn", usage };
    const reply = appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: root, type: "msg.assistant", data, parent: ask.id });
    appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: root, type: "execution.ended", data: { executionId, outcome: "done" } });
    return reply;
  };
  const fork = async (at: string) => (await json(`/api/threads/${root}/branch`, { at, how: "after", clientId: crypto.randomUUID() })).body.thread as string;
  const notes = (thread: string) =>
    branchView((each) => threadEvents(desk.db, each), thread).filter((event) => event.type === "msg.system" && (event.data as EventData["msg.system"]).text.includes(memory.id));

  const before = await fork(exchange("first", "e-tell-1").id);
  expect((await listed(memory.id)).chats).toEqual([{ id: root, title: `Chat ${root}` }]);
  await json(`/api/memory/${memory.id}/forget`, {});
  desk.running.add(before);
  expect((await json(`/api/memory/${memory.id}/tell`, {})).status).toBe(409);
  desk.running.delete(before);

  expect((await json(`/api/memory/${memory.id}/tell`, {})).body).toEqual({ told: [root, before] });
  expect(notes(root)).toHaveLength(1);
  expect(notes(before)).toHaveLength(1);

  const after = await fork(exchange("second", "e-tell-2").id);
  expect(notes(after)).toHaveLength(1);
  expect((await json(`/api/memory/${memory.id}/tell`, {})).body).toEqual({ told: [] });
  expect(notes(after)).toHaveLength(1);
});

test("Delete for good redacts each of the memory's events, and it is gone from the list (G509)", async () => {
  const repo = folder("purge");
  const memory = await add("Deploy key lives in the vault.", { folder: repo });
  await json(`/api/memory/${memory.id}/edit`, { text: "The deploy key lives in the vault." });
  const own = () => eventsOfTypes(desk.db, ["memory.saved", "memory.edited", "memory.forgotten"], MEMORY_THREAD).filter((event) => (event.data as { id: string }).id === memory.id);

  expect((await json(`/api/memory/${memory.id}/purge`, {})).body).toEqual({ ok: true });
  const events = own();
  expect(events.map((event) => event.type)).toEqual(["memory.saved", "memory.edited", "memory.forgotten"]);
  const redacted = eventsOfTypes(desk.db, ["event.redacted"], MEMORY_THREAD).map((event) => (event.data as EventData["event.redacted"]).target);
  for (const event of events) expect(redacted).toContain(event.id);
  const raw = desk.db.query<{ raw: string }, []>("SELECT raw FROM events").all().map((row) => row.raw).join("\n");
  expect(raw).not.toContain("lives in the vault");

  expect(await listed(memory.id)).toBeUndefined();
  expect(JSON.stringify((await json("/api/memory")).body)).not.toContain("vault");
  expect(memoriesFor(desk.db, repo).map((each) => each.id)).not.toContain(memory.id);
  for (const action of ["restore", "purge", "tell", "edit"]) {
    expect((await json(`/api/memory/${memory.id}/${action}`, { text: "back" })).status).toBe(404);
  }
});

// One model call in a chat, stored as the loop stores it: the tool_use in the
// reply, tool.started, the card when asked, and the result.
function chatCall(thread: string, name: string, input: Record<string, unknown>, output: string, card?: string) {
  const append = (type: string, data: unknown, parent?: string) => appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread, type, data, parent });
  const executionId = `e-${crypto.randomUUID()}`;
  const callId = `call-${crypto.randomUUID()}`;
  const asked = append("msg.user", { text: `please ${name}`, clientId: callId });
  append("execution.started", { executionId });
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const content = [{ type: "tool_use", id: callId, name, input, caller: { type: "direct" } }];
  append("msg.assistant", { executionId, model: "fake", content, stopReason: "tool_use", usage }, asked.id);
  append("tool.started", { executionId, callId, name, input, title: name, kind: "other" });
  if (card) append("perm.asked", { executionId, callId, askId: `ask-${callId}`, tool: name, reason: "Save this memory?", summary: card, asks: [], once: true });
  append("tool.ended", { executionId, callId, status: "completed", output, ms: 1 });
  append("execution.ended", { executionId, outcome: "done" });
  return callId;
}

// Audit 2, MEMA-2: the text also sits in the chats that saved, forgot or recalled it.
test("Delete for good also redacts the remember call that saved it, a forget's card and every recall that showed it", async () => {
  const text = "Staging admin login is ops / Hunter-two-blue-whale";
  const saver = chatPinning("t-purge-saver", []);
  const callId = chatCall(saver, "remember", { text }, "Saved.", text);
  const saved = saveMemory(desk.db, desk.deps.node, desk.deps.clock, { text, scope: "owner", by: { thread: saver, call: callId, model: "fake", asked: "card" }, reviewed: true });
  if ("refused" in saved) throw new Error(saved.refused);
  const id = saved.memory.id;
  const reader = chatPinning("t-purge-reader", []);
  chatCall(reader, "recall", { query: "staging" }, `Memories matching "staging":\n\n${id}, for every chat, saved 2026-12-20 10:00 UTC.\nSaved by the owner.\n  ${text}`);
  chatCall(reader, "forget", { id }, "The owner didn't forget this.", text);
  const other = chatCall(reader, "recall", { query: "deploys" }, "No memory for this chat matches \"deploys\".");
  const rawOf = (thread: string) => threadEvents(desk.db, thread).map((event) => JSON.stringify(event.data)).join("\n");

  desk.running.add(reader);
  expect((await json(`/api/memory/${id}/purge`, {})).status).toBe(409);
  expect(await listed(id)).toBeDefined();
  desk.running.delete(reader);

  expect((await json(`/api/memory/${id}/purge`, {})).body).toEqual({ ok: true });
  for (const thread of [saver, reader]) expect(rawOf(thread)).not.toContain("Hunter-two");
  const raw = desk.db.query<{ raw: string }, []>("SELECT raw FROM events").all().map((row) => row.raw).join("\n");
  expect(raw).not.toContain("Hunter-two");
  // Only the calls that held it: an unrelated recall keeps its result.
  const untouched = threadEvents(desk.db, reader).find((event) => event.type === "tool.ended" && (event.data as EventData["tool.ended"]).callId === other);
  expect((untouched!.data as EventData["tool.ended"]).output).toContain("deploys");
  const redactions = () => eventsOfTypes(desk.db, ["event.redacted"], reader).length + eventsOfTypes(desk.db, ["event.redacted"], saver).length;
  expect(redactions()).toBe(3);
});

test("Delete for good also redacts the observer pass a kept line came from", async () => {
  const text = "Always tag releases with the orange-kite word.";
  const chat = chatPinning("t-purge-observed", []);
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const content = [{ type: "text", text: `- (10:00) [high] ${text} (lasting, owner)`, citations: null }];
  const pass = appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: chat, type: "om.observed", data: { from: null, through: "x", model: "fake", content, usage, tokens: 1 } });
  const saved = saveMemory(desk.db, desk.deps.node, desk.deps.clock, { text, scope: "owner", by: { thread: chat, observed: pass.id, line: 1, asked: "suggested" }, reviewed: true });
  if ("refused" in saved) throw new Error(saved.refused);

  expect((await json(`/api/memory/${saved.memory.id}/purge`, {})).body).toEqual({ ok: true });
  expect(eventsOfTypes(desk.db, ["event.redacted"], chat).map((event) => (event.data as EventData["event.redacted"]).target)).toEqual([pass.id]);
  expect(JSON.stringify(threadEvents(desk.db, chat))).not.toContain("orange-kite");
});

// A list over the cap that capText cut before recall listed whole notes: the
// note straddling the tail's start kept its text but lost its id line.
test("Delete for good also redacts a cut recall list that may hold the text without its id", async () => {
  const text = "The release key sits in the blue-heron drawer.";
  const saved = saveMemory(desk.db, desk.deps.node, desk.deps.clock, { text, scope: "owner", by: { owner: true }, reviewed: true });
  if ("refused" in saved) throw new Error(saved.refused);
  const reader = chatPinning("t-purge-cut", []);
  const cut = `Every memory for this chat, newest first:\n\nmem-0a0a0a, for every chat, saved 2026-12-20 10:00 UTC.\nSaved by the owner.\n  Other note.\n\n[... 4000 characters cut from the middle ...]\n\n  ${text}`;
  chatCall(reader, "recall", {}, cut);
  const whole = chatCall(reader, "recall", {}, "Every memory for this chat, newest first:\n\nmem-0b0b0b, for every chat, saved 2026-12-20 10:00 UTC.\nSaved by the owner.\n  Unrelated.");

  expect((await json(`/api/memory/${saved.memory.id}/purge`, {})).body).toEqual({ ok: true });
  expect(JSON.stringify(threadEvents(desk.db, reader))).not.toContain("blue-heron");
  const untouched = threadEvents(desk.db, reader).find((event) => event.type === "tool.ended" && (event.data as EventData["tool.ended"]).callId === whole);
  expect((untouched!.data as EventData["tool.ended"]).output).toContain("Unrelated.");
});

// The reflector keeps high lines as written, so a reflection made after the
// pass stands in for it holding the line.
test("Delete for good also redacts each reflection that stands in for the kept line's pass", async () => {
  const text = "Ship builds from the green-otter branch only.";
  const chat = chatPinning("t-purge-reflected", []);
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const append = (type: string, data: unknown) => appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: chat, type, data });
  const line = `- (10:00) [high] ${text} (lasting, owner)`;
  const content = [{ type: "text", text: line, citations: null }];
  const earlier = append("om.observed", { from: null, through: "a", model: "fake", content: [{ type: "text", text: "- (09:00) [low] Hello.", citations: null }], usage, tokens: 1 });
  const before = append("om.reflected", { through: earlier.id, model: "fake", content: [{ type: "text", text: "- (09:00) [low] Hello.", citations: null }], usage });
  const pass = append("om.observed", { from: "a", through: "b", model: "fake", content, usage, tokens: 1 });
  const reflection = append("om.reflected", { through: pass.id, model: "fake", content, usage });
  const later = append("om.observed", { from: "b", through: "c", model: "fake", content: [{ type: "text", text: "- (11:00) [low] Bye.", citations: null }], usage, tokens: 1 });
  const laterReflection = append("om.reflected", { through: later.id, model: "fake", content, usage });
  const saved = saveMemory(desk.db, desk.deps.node, desk.deps.clock, { text, scope: "owner", by: { thread: chat, observed: pass.id, line: 1, asked: "suggested" }, reviewed: true });
  if ("refused" in saved) throw new Error(saved.refused);

  expect((await json(`/api/memory/${saved.memory.id}/purge`, {})).body).toEqual({ ok: true });
  const redacted = eventsOfTypes(desk.db, ["event.redacted"], chat).map((event) => (event.data as EventData["event.redacted"]).target);
  expect(redacted.sort()).toEqual([pass.id, reflection.id, laterReflection.id].sort());
  expect(redacted).not.toContain(before.id);
  expect(JSON.stringify(threadEvents(desk.db, chat))).not.toContain("green-otter");
});

// An open tab, as a page load makes one: the log replayed from the start, then every live frame.
async function openTab() {
  const store = createStore();
  // Bun's WebSocket accepts headers; its types only describe the browser constructor.
  const ws = new WebSocket(`ws://${desk.host}/api/live`, { headers: desk.headers } as unknown as string[]);
  const frames: ServerFrame[] = [];
  ws.onmessage = (e) => {
    const frame = JSON.parse(e.data as string) as ServerFrame;
    frames.push(frame);
    store.apply(frame);
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.send(JSON.stringify({ type: "hello", after: 0 }));
  await until(() => frames.some((frame) => frame.type === "synced"));
  return { ws, frames, store };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

test("Delete for good reaches an open tab: its copy of the text is blanked, with no reload", async () => {
  const memory = await add("The staging password hint is a blue whale.");
  const tab = await openTab();
  const held = () => JSON.stringify(tab.store.get().events.get(MEMORY_THREAD) ?? []);
  expect(held()).toContain("blue whale");
  try {
    expect((await json(`/api/memory/${memory.id}/purge`, {})).body).toEqual({ ok: true });
    const live = () => tab.frames.flatMap((frame) => (frame.type === "event" ? [frame.event] : []));
    await until(() => live().some((event) => event.type === "event.redacted"));
    await until(() => !held().includes("blue whale"));
    expect(live().some((event) => event.type === "memory.forgotten" && (event.data as { id: string }).id === memory.id)).toBe(true);
  } finally {
    tab.ws.close();
  }
});

const typesIn = (tab: Awaited<ReturnType<typeof openTab>>, id: string) =>
  (tab.store.get().events.get(MEMORY_THREAD) ?? []).filter((event) => (event.data as { id?: string }).id === id).map((event) => event.type);

// A tab keeps its own copy of the memory thread, and a reconnect replays only
// from its cursor, so a change that isn't published live is lost to that tab.
test("every owner change reaches an open tab, and a reconnect from its cursor holds the same history as a fresh tab", async () => {
  const tab = await openTab();
  const { id } = await add("Prefers short commits.");
  await json(`/api/memory/${id}/edit`, { text: "Prefers short commit messages." });
  await json(`/api/memory/${id}/forget`, {});
  await json(`/api/memory/${id}/restore`, {});
  await until(() => typesIn(tab, id).length === 4);
  expect(typesIn(tab, id)).toEqual(["memory.saved", "memory.edited", "memory.forgotten", "memory.restored"]);
  expect(memoryChanges(tab.store.get().events.get(MEMORY_THREAD)!)[0]).toMatchObject({ id, verb: "restored", text: "Prefers short commit messages." });

  // Any later published event moves the cursor past the memory events.
  await json("/api/threads", {});
  await until(() => tab.store.get().threads.size > 0);
  tab.ws.close();
  const reconnect = new WebSocket(`ws://${desk.host}/api/live`, { headers: desk.headers } as unknown as string[]);
  reconnect.onmessage = (e) => tab.store.apply(JSON.parse(e.data as string) as ServerFrame);
  await new Promise((resolve) => (reconnect.onopen = resolve));
  reconnect.send(JSON.stringify({ type: "hello", after: tab.store.get().cursor }));
  await Bun.sleep(50);
  const fresh = await openTab();
  try {
    expect(tab.store.get().events.get(MEMORY_THREAD)).toEqual(fresh.store.get().events.get(MEMORY_THREAD));
  } finally {
    reconnect.close();
    fresh.ws.close();
  }
});

test("Delete for good leaves no row for the memory in an open tab's Activity list", async () => {
  const { id } = await add("The staging hint is a blue whale.");
  const tab = await openTab();
  try {
    await json(`/api/memory/${id}/purge`, {});
    await until(() => (tab.store.get().events.get(MEMORY_THREAD) ?? []).some((event) => event.type === "event.redacted"));
    expect(memoryChanges(tab.store.get().events.get(MEMORY_THREAD)!).filter((change) => change.id === id)).toEqual([]);
  } finally {
    tab.ws.close();
  }
});

test("without-asking writes the folder the owner named through the owner's writer, keeping the rest and a version (G507)", async () => {
  const repo = folder("switch");
  const file = permissionsFile();
  const deny = { tool: "run_command", match: "rm *", effect: "deny" };
  writeFileSync(file, JSON.stringify({ rules: [deny], readEnvFiles: { "/w": true } }));

  const on = await json("/api/memory/without-asking", { folder: repo, on: true });
  expect(on.body).toEqual({ saveWithoutAsking: [repo] });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ rules: [deny], readEnvFiles: { "/w": true }, memory: { saveWithoutAsking: [repo] } });
  expect(savesWithoutAsking(file, { scope: { folder: repo } })).toBe(true);
  expect(readdirSync(join(dirname(file), "history", "permissions"))).toHaveLength(1);
  expect((await json("/api/memory")).body.saveWithoutAsking).toEqual([repo]);

  // Turning it on twice lists the folder once.
  await json("/api/memory/without-asking", { folder: repo, on: true });
  expect(JSON.parse(readFileSync(file, "utf8")).memory.saveWithoutAsking).toEqual([repo]);

  expect((await json("/api/memory/without-asking", { folder: repo, on: false })).body).toEqual({ saveWithoutAsking: [] });
  expect(savesWithoutAsking(file, { scope: { folder: repo } })).toBe(false);
  expect((await json("/api/memory/without-asking", { folder: "relative", on: true })).status).toBe(400);
});

// A chat can swap a folder for a link, as swappedFolder guards against
// everywhere else. Following it would loosen a folder the owner never named.
test("without-asking refuses to turn on through a link, naming where it leads", async () => {
  const file = permissionsFile();
  writeFileSync(file, JSON.stringify({ rules: [] }));
  const elsewhere = folder("switch-elsewhere");
  const link = join(desk.deps.defaults.workspace, "switch-link");
  symlinkSync(elsewhere, link);

  const on = await json("/api/memory/without-asking", { folder: link, on: true });
  expect(on.status).toBe(409);
  expect(on.body).toBe(`${link} is now a link to ${elsewhere}; desk won't follow it.`);
  expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ rules: [] }));
  expect(savesWithoutAsking(file, { scope: { folder: elsewhere } })).toBe(false);
});

test("without-asking turns off a listed folder a chat swapped for a link, so swapping it back saves nothing unasked", async () => {
  const file = permissionsFile();
  writeFileSync(file, JSON.stringify({ rules: [] }));
  const repo = folder("switch-swapped");
  const elsewhere = folder("switch-swapped-elsewhere");
  await json("/api/memory/without-asking", { folder: repo, on: true });

  const moved = `${repo}-old`;
  renameSync(repo, moved);
  symlinkSync(elsewhere, repo);
  expect((await json("/api/memory/without-asking", { folder: repo, on: false })).body).toEqual({ saveWithoutAsking: [] });

  rmSync(repo);
  renameSync(moved, repo);
  expect(savesWithoutAsking(file, { scope: { folder: repo } })).toBe(false);
});

test("without-asking leaves a broken permissions.json alone", async () => {
  const file = permissionsFile();
  const broken = JSON.stringify({ rules: [], memory: { saveWithoutAsking: ["/a"], typo: true } });
  writeFileSync(file, broken);
  const res = await json("/api/memory/without-asking", { folder: folder("broken"), on: true });
  expect(res.status).toBe(409);
  expect(res.body).toStartWith("Fix permissions.json first");
  expect(readFileSync(file, "utf8")).toBe(broken);

  writeFileSync(file, "{ not json");
  expect((await json("/api/memory/without-asking", { folder: folder("broken"), on: true })).status).toBe(409);
  expect(readFileSync(file, "utf8")).toBe("{ not json");
});
