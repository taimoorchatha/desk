// Continuing a record on the agent it ran on (#142): with no model picked, the
// estimate and the continue route start on that agent when desk lists it (on
// and found), say so in `recordAgent`, and fall back to the usual default
// otherwise. Made-up agent names only.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ChatItem, createdEvent, messageEvents } from "../../src/import/events.ts";
import type { ImportedChat } from "../../src/import/form.ts";
import { kiroReader } from "../../src/import/readers/kiro.ts";
import * as sandbox from "../../src/sandbox/index.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { EventData, ModelInfo } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";

const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-continue-agent-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let desk: ReturnType<typeof startDesk>;
let noShared: ReturnType<typeof spyOn>;
beforeEach(() => {
  desk = startDesk();
  noShared = spyOn(sandbox, "sharedFolders").mockReturnValue([]);
});
afterEach(() => {
  noShared.mockRestore();
  desk.stop();
});

const SHORT: ChatItem[] = [
  { kind: "message", role: "user", text: "Why does the upload test fail?" },
  { kind: "message", role: "assistant", text: "The retry is missing." },
];
// Over an agent's budget (40% of 200,000 tokens), each message well under it.
const LONG: ChatItem[] = Array.from({ length: 40 }, (_, i) => ({ kind: "message", role: i % 2 ? "assistant" : "user", text: `${i} ${"x".repeat(10_000)}` }));

const MODEL: ModelInfo = { id: "fake", name: "fake", contextWindow: 200_000, efforts: ["low", "medium", "high"] };
// An agent as the picker lists it when it is on and found (src/llm/connection.ts, agentModels).
const KIRO: ModelInfo = { id: "kiro", name: "Kiro", provider: "kiro", efforts: [], contextWindow: 0, tools: "native" };

function record(thread: string, agent: string | undefined, items = SHORT): void {
  const chat = { source: "kiro", id: `kiro-${thread}`, title: "Fix the upload test", agent, items, skipped: {} };
  for (const input of [createdEvent(chat, thread, "batch-1"), ...messageEvents(chat, thread)]) appendEvent(desk.db, desk.deps.node, desk.deps.clock, input);
}

const created = (thread: string) => threadEvents(desk.db, thread)[0]!.data as EventData["thread.created"];

async function estimate(thread: string, query = ""): Promise<Record<string, unknown>> {
  const res = await desk.api(`/api/imports/records/${thread}/continue${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

async function continueRecord(thread: string, body: object = {}): Promise<string> {
  const res = await desk.api(`/api/imports/records/${thread}/continue`, { how: "whole", text: "What did we decide?", clientId: "c-1", ...body });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

test("a record that ran on an agent desk has on starts there, in place, without picking it", async () => {
  record("rec", "kiro:demo-reviewer");
  desk.deps.models = async () => [MODEL, KIRO];
  expect(await estimate("rec")).toMatchObject({ provider: "kiro", model: "kiro", budget: 80_000, recordAgent: { agent: "kiro", name: "Kiro", named: "demo-reviewer", on: true, picksNamed: true } });
  const id = await continueRecord("rec", { inPlace: true });
  expect(created(id)).toMatchObject({ provider: "kiro", model: "kiro", namedAgent: "demo-reviewer", continues: { record: "rec", how: "whole", inPlace: true } });
  expect(desk.started).toEqual([id]);
});

// The named agent sets its own model, so the options Kiro last ran on aren't pinned over it.
test("a chat that continues on the record's named agent starts with no remembered option picks", async () => {
  const remembered = { kiro: { last: "auto", byModel: { auto: [{ id: "model", name: "Model", category: "model", current: "auto", values: [{ value: "auto", name: "Auto" }] }] } } };
  writeFileSync(join(dirname(desk.deps.settingsFile!), "agent-options.json"), JSON.stringify(remembered));
  desk.deps.models = async () => [MODEL, KIRO];
  record("named", "kiro:Demo Reviewer");
  const named = await continueRecord("named", { clientId: "c-named" });
  expect(created(named).namedAgent).toBe("Demo Reviewer");
  expect(threadEvents(desk.db, named).map((event) => event.type)).not.toContain("agent.option_set");
  record("plain", "kiro");
  const plain = await continueRecord("plain", { clientId: "c-plain" });
  expect(created(plain).namedAgent).toBeUndefined();
  expect(threadEvents(desk.db, plain).map((event) => event.type)).toContain("agent.option_set");
});

test("the owner picking the record's agent by hand still gets its named agent", async () => {
  record("rec", "kiro:demo-reviewer");
  desk.deps.models = async () => [MODEL, KIRO];
  const id = await continueRecord("rec", { provider: "kiro", model: "kiro" });
  expect(created(id)).toMatchObject({ provider: "kiro", namedAgent: "demo-reviewer" });
});

test("the long-record choices start on the agent too: the recent part goes on it", async () => {
  record("long", "kiro", LONG);
  desk.deps.models = async () => [MODEL, KIRO];
  expect(await estimate("long")).toMatchObject({ provider: "kiro", fits: false, recordAgent: { agent: "kiro", on: true } });
  const id = await continueRecord("long", { how: "recent", inPlace: true });
  expect(created(id)).toMatchObject({ provider: "kiro", continues: { how: "recent", inPlace: true } });
});

test("the owner's pick wins over the agent the record ran on, which the estimate still names", async () => {
  record("rec", "kiro");
  desk.deps.models = async () => [MODEL, KIRO];
  const picked = await estimate("rec", "?provider=anthropic&model=fake");
  expect(picked).toMatchObject({ provider: "anthropic", model: "fake", recordAgent: { agent: "kiro", on: true } });
  const id = await continueRecord("rec", { provider: "anthropic", model: "fake" });
  expect(created(id).provider).toBeUndefined();
  expect(created(id).model).toBe("fake");
  expect(created(id).namedAgent).toBeUndefined();
});

test("an agent desk doesn't have on is named as off, and the usual default starts", async () => {
  record("rec", "kiro:demo-reviewer");
  desk.deps.models = async () => [MODEL];
  const answer = await estimate("rec");
  expect(answer).toMatchObject({ provider: "anthropic", model: "fake", recordAgent: { agent: "kiro", named: "demo-reviewer", on: false } });
  const id = await continueRecord("rec");
  expect(created(id)).toMatchObject({ model: "fake" });
  expect(created(id).provider).toBeUndefined();
  expect(created(id).namedAgent).toBeUndefined();
});

test("an unknown or malformed agent, or none, starts nothing and isn't named", async () => {
  desk.deps.models = async () => [MODEL, KIRO];
  for (const [thread, agent] of [["unknown", "acme:helper"], ["malformed", "kiro:../x"], ["none", undefined]] as const) {
    record(thread, agent);
    const answer = await estimate(thread);
    expect(answer).toMatchObject({ provider: "anthropic", model: "fake" });
    expect(answer.recordAgent).toBeUndefined();
    const id = await continueRecord(thread, { clientId: `c-${thread}` });
    expect(created(id).provider).toBeUndefined();
  }
});

test("when the model list doesn't answer, the agent is named without calling it on or off", async () => {
  record("rec", "kiro");
  desk.deps.models = async () => {
    throw new Error("listing failed");
  };
  const answer = await estimate("rec");
  expect(answer.recordAgent).toEqual({ agent: "kiro", name: "Kiro" });
});

// Kiro, like the Amazon Q CLI it came from, puts no rule on an agent's name.
test("a Kiro chat on an agent whose name has a space starts on Kiro, read by the real Kiro reader", async () => {
  const dbPath = join(process.env.HOME as string, "kiro-spaced.sqlite3");
  const kiroDb = new Database(dbPath);
  kiroDb.run("CREATE TABLE conversations (key TEXT PRIMARY KEY, value TEXT)");
  const history = [[{ content: { Prompt: { prompt: "Why do retries double-charge?" } } }, { Response: { message_id: "r1", content: "Look at the handler." } }]];
  const conversation = { conversation_id: "k1", history, context_manager: { current_profile: "Code Reviewer" } };
  kiroDb.run("INSERT INTO conversations VALUES (?, ?)", ["/work/a", JSON.stringify(conversation)]);
  kiroDb.close();
  const chats: ImportedChat[] = [];
  for await (const found of kiroReader.read(dbPath, {})) if (!("problem" in found)) chats.push(found);
  expect(chats[0]!.agent).toBe("kiro:Code Reviewer");
  record("spaced", chats[0]!.agent);
  desk.deps.models = async () => [MODEL, KIRO];
  expect(await estimate("spaced")).toMatchObject({ provider: "kiro", recordAgent: { agent: "kiro", named: "Code Reviewer", on: true } });
});

// Kiro saves current_profile "default" for a chat on its built-in default
// agent: it continues on Kiro as it starts, with the remembered picks, both
// read fresh and from a record imported as "kiro:default" before.
test("a Kiro chat on its default agent continues on Kiro with the remembered picks, not on an agent named default", async () => {
  const dbPath = join(process.env.HOME as string, "kiro-default.sqlite3");
  const kiroDb = new Database(dbPath);
  kiroDb.run("CREATE TABLE conversations (key TEXT PRIMARY KEY, value TEXT)");
  const history = [[{ content: { Prompt: { prompt: "Why do retries double-charge?" } } }, { Response: { message_id: "r1", content: "Look at the handler." } }]];
  const conversation = { conversation_id: "k1", history, context_manager: { current_profile: "default" } };
  kiroDb.run("INSERT INTO conversations VALUES (?, ?)", ["/work/a", JSON.stringify(conversation)]);
  kiroDb.close();
  const chats: ImportedChat[] = [];
  for await (const found of kiroReader.read(dbPath, {})) if (!("problem" in found)) chats.push(found);
  expect(chats[0]!.agent).toBe("kiro");

  const remembered = { kiro: { last: "auto", byModel: { auto: [{ id: "model", name: "Model", category: "model", current: "auto", values: [{ value: "auto", name: "Auto" }] }] } } };
  writeFileSync(join(dirname(desk.deps.settingsFile!), "agent-options.json"), JSON.stringify(remembered));
  desk.deps.models = async () => [MODEL, KIRO];
  record("fresh", chats[0]!.agent);
  record("older", "kiro:default");
  for (const thread of ["fresh", "older"]) {
    expect((await estimate(thread)).recordAgent).toEqual({ agent: "kiro", name: "Kiro", on: true });
    const id = await continueRecord(thread, { clientId: `c-${thread}` });
    expect(created(id)).toMatchObject({ provider: "kiro", model: "kiro" });
    expect(created(id).namedAgent).toBeUndefined();
    expect(threadEvents(desk.db, id).map((event) => event.type)).toContain("agent.option_set");
  }
});
