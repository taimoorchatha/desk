// Prepared summaries (docs/spec/compaction.md, decision 16): written in the
// background after a reply past the mark, applied at the trigger with no model call.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CompactionSettings, createCompactions } from "../../src/compaction/auto.ts";
import { type Flavour, summaryFlavour } from "../../src/compaction/flavours.ts";
import { SUMMARY_PROMPT } from "../../src/compaction/prompt.ts";
import { createBus } from "../../src/bus.ts";
import { config } from "../../src/config.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { SUMMARY_HEADER } from "../../src/loop/compacted.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { createThreadCache } from "../../src/loop/thread-cache.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { AppendInput, EventData, Llm, LlmRequest, ServerFrame, StoredEvent, ToolDef } from "../../src/types.ts";
import { createChat } from "./chat.ts";

// settings.json follows config.home, so the owner's own file is never read.
const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-prepare-")));
const savedHome = config.home;
beforeAll(() => {
  config.home = home;
  writeFileSync(join(home, "settings.json"), JSON.stringify({ compaction: { windows: { fake: 1000 } } }));
});
afterAll(() => {
  config.home = savedHome;
  rmSync(home, { recursive: true, force: true });
});

// A window of 1,000 tokens: the trigger is at 800, the mark at 560.
const small: CompactionSettings = { windows: { fake: 1000, other: 1000 } };

// A chat whose appends go out on the bus as reply.ts's do, with the
// automatic check wired to it, and how many summaries the model wrote.
function setup(settings: CompactionSettings = small, created: Record<string, unknown> = {}, opts: { llm?: Llm; flavours?: Flavour[] } = {}) {
  const chat = createChat(created);
  const bus = createBus();
  const frames: ServerFrame[] = [];
  bus.subscribe((frame) => void frames.push(frame));
  let summaries = 0;
  const llm =
    opts.llm ??
    createFakeLlm(() => {
      summaries++;
      return { text: `<summary>Summary ${summaries}.</summary>`, usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0 } };
    });
  const append = (...inputs: AppendInput[]) => {
    for (const input of inputs) bus.publish({ type: "event", event: chat.append(input.type, input.data, input.parent) });
  };
  const compactions = createCompactions({ llm, bus, append, eventsOf: () => chat.view(), settings: () => settings, flavours: opts.flavours });
  const beforeStep = (executionId = "e1") => compactions.beforeStep("t1", { executionId }, new AbortController().signal);
  const ofType = (type: string) => chat.view().filter((event) => event.type === type);
  // An exchange whose reply reaches the bus, as a stored reply does.
  const replied = (text: string, input: number) => {
    const reply = chat.exchange(text, input);
    bus.publish({ type: "event", event: reply });
    return reply;
  };
  const store = (type: string, data: unknown) => append({ thread: "t1", type, data });
  return { chat, bus, frames, beforeStep, ofType, replied, store, summaries: () => summaries };
}

// The listener works after the reply's own turn of the event loop.
async function until(condition: () => boolean) {
  while (!condition()) await Bun.sleep(1);
}

// Long enough for a summary the fake would write, for checks that none was.
const quiet = () => Bun.sleep(30);

test("past the mark a reply leads to a prepared summary, which changes no request and shows nothing", async () => {
  const { chat, frames, ofType, replied, summaries } = setup();
  replied("one", 500);
  await quiet();
  expect(summaries()).toBe(0);

  const two = replied("two", 600);
  await until(() => ofType("context.prepared").length === 1);
  const before = buildRequest(chat.view().filter((event) => event.type !== "context.prepared"), { maxTokens: 1000 });
  expect(summaries()).toBe(1);
  const [prepared] = ofType("context.prepared");
  expect(prepared!.data).toMatchObject({ through: two.parent, how: "desk", model: "fake", tokens: { before: 610 } });
  expect(buildRequest(chat.view(), { maxTokens: 1000 })).toEqual(before);
  expect(frames.some((frame) => frame.type === "compaction.live")).toBe(false);
  expect(ofType("context.compacted")).toHaveLength(0);
});

test("at the trigger the prepared summary goes in at once, with its fields and no model call", async () => {
  const { chat, frames, beforeStep, ofType, replied, summaries } = setup();
  replied("one", 600);
  await until(() => ofType("context.prepared").length === 1);
  chat.exchange("two", 900);
  expect(await beforeStep()).toEqual({ stored: true });

  expect(summaries()).toBe(1);
  const [prepared] = ofType("context.prepared");
  const [compacted] = ofType("context.compacted");
  const { tokens: _, ...written } = prepared!.data as EventData["context.prepared"];
  expect(compacted!.data).toMatchObject({ ...written, by: "auto", executionId: "e1", prepared: prepared!.id, tokens: { before: 910 } });
  expect(frames.some((frame) => frame.type === "compaction.live")).toBe(false);
  // The next request starts from the summary.
  const first = buildRequest(chat.view(), { maxTokens: 1000 }).messages[0]!.content as { text: string }[];
  expect(first[0]!.text).toContain("Summary 1.");
});

test("one summary is written per chat at a time, and the trigger waits for it rather than paying twice", async () => {
  const gate = Promise.withResolvers<void>();
  let streams = 0;
  const fake = createFakeLlm(() => ({ text: "<summary>S.</summary>" }));
  const llm: Llm = {
    ...fake,
    async stream(request, onEvent, signal) {
      streams++;
      await gate.promise;
      return fake.stream(request, onEvent, signal);
    },
  };
  const { chat, frames, beforeStep, ofType, replied } = setup(small, {}, { llm });
  replied("one", 600);
  replied("two", 650);
  await until(() => streams === 1);
  chat.exchange("three", 900);
  const stepping = beforeStep();
  const liveStates = () => frames.filter((frame) => frame.type === "compaction.live").map((frame) => (frame as { state: string }).state);
  await until(() => liveStates().length === 1);
  expect(liveStates()).toEqual(["running"]);

  gate.resolve();
  expect(await stepping).toEqual({ stored: true });
  expect(liveStates()).toEqual(["running", "ended"]);
  expect(streams).toBe(1);
  expect(ofType("context.compacted")[0]!.data).toHaveProperty("prepared", ofType("context.prepared")[0]!.id);
});

test("a rewind, a redaction, a model change, a compaction, a flavour change or auto turned off discards it", async () => {
  const discards: [string, unknown][] = [
    ["checkpoint.restored", { checkpointEventId: "c", files: [], commitBefore: "x" }],
    ["event.redacted", { target: "nothing", reason: "secret" }],
    ["thread.model_changed", { model: "other" }],
    ["compaction.chat_set", { flavour: "summary" }],
    ["compaction.chat_set", { auto: false }],
  ];
  for (const [type, data] of discards) {
    const { chat, beforeStep, ofType, replied, store, summaries } = setup();
    replied("one", 600);
    await until(() => ofType("context.prepared").length === 1);
    store(type, data);
    store("compaction.chat_set", { auto: true });
    chat.exchange("two", 900);
    await beforeStep();
    expect(summaries()).toBe(2);
    expect(ofType("context.compacted")[0]!.data).not.toHaveProperty("prepared");
  }

  // The owner's /compact moved the cut: the next trigger compacts fresh too.
  const { chat, beforeStep, ofType, replied, summaries } = setup();
  replied("one", 600);
  await until(() => ofType("context.prepared").length === 1);
  const compacted = { how: "desk", by: "owner", through: ofType("msg.user")[0]!.id, model: "fake", content: [{ type: "text", text: "S." }], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, tokens: { before: 610, after: 100 } };
  chat.append("context.compacted", compacted);
  chat.exchange("two", 900);
  await beforeStep();
  expect(summaries()).toBe(2);
  expect(ofType("context.compacted")[1]!.data).not.toHaveProperty("prepared");
});

test("a chat that changes while its summary is written stores none, and prepares again after the next reply", async () => {
  const gate = Promise.withResolvers<void>();
  let streams = 0;
  const fake = createFakeLlm(() => ({ text: "<summary>S.</summary>" }));
  // Only the first summary waits, so the chat can change while it is written.
  const llm: Llm = {
    ...fake,
    async stream(request, onEvent, signal) {
      if (++streams === 1) await gate.promise;
      return fake.stream(request, onEvent, signal);
    },
  };
  const { ofType, replied, store } = setup(small, {}, { llm });
  replied("one", 600);
  await until(() => streams === 1);
  store("thread.model_changed", { model: "other" });
  gate.resolve();
  await quiet();
  expect(ofType("context.prepared")).toHaveLength(0);

  replied("two", 650);
  await until(() => ofType("context.prepared").length === 1);
  expect(ofType("context.prepared")[0]!.data).toHaveProperty("model", "other");
});

test("redacting the parent while its branch's summary is written stops it, so the branch never quotes the redacted text", async () => {
  const SECRET = "sk-live-SECRET-123";
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const bus = createBus();
  // The reply loop's cache, which builds a branch's view from its parent's events.
  const eventsOf = createThreadCache(db, bus).viewOf;
  const add = (thread: string, type: string, data: unknown, parent?: string): StoredEvent => {
    const event = appendEvent(db, "node-a", clock, { thread, type, data, parent });
    bus.publish({ type: "event", event });
    return event;
  };
  const usage = (input: number) => ({ input, output: 10, cacheRead: 0, cacheWrite: 0 });
  const reply = (thread: string, text: string, input: number) => {
    const asked = add(thread, "msg.user", { text, clientId: text });
    return add(thread, "msg.assistant", { executionId: "e1", model: "fake", content: [{ type: "text", text: "ok", citations: null }], stopReason: "end_turn", usage: usage(input) }, asked.id);
  };
  const created = { title: "T", model: "fake", effort: "high", system: "Be brief." };
  add("A", "thread.created", created);
  const first = reply("A", `my key is ${SECRET}`, 100);
  const secret = eventsOf("A").find((event) => event.type === "msg.user")!;
  add("B", "thread.created", { ...created, branch: { chat: "A", from: "A", after: first.id, through: first.id, how: "after" } });

  // The summary quotes what it reads, as a real one may. Only the first waits.
  const gate = Promise.withResolvers<void>();
  let streams = 0;
  const fake = createFakeLlm((request) => {
    const quotes = JSON.stringify(request.messages).includes(SECRET);
    return { text: `<summary>${quotes ? SECRET : "No key."}</summary>`, usage: usage(50) };
  });
  const llm: Llm = {
    ...fake,
    async stream(request, onEvent, signal) {
      if (++streams === 1) await gate.promise;
      return fake.stream(request, onEvent, signal);
    },
  };
  const append = (...inputs: AppendInput[]) => {
    for (const input of inputs) add(input.thread, input.type, input.data, input.parent);
  };
  const compactions = createCompactions({ llm, bus, append, eventsOf, settings: () => small });

  reply("B", "go on", 600);
  await until(() => streams === 1);
  for (const event of redact(db, "node-a", clock, secret, "secret")) bus.publish({ type: "event", event });
  gate.resolve();
  await quiet();
  expect(eventsOf("B").filter((event) => event.type === "context.prepared")).toHaveLength(0);

  reply("B", "and more", 900);
  await compactions.beforeStep("B", { executionId: "e2" }, new AbortController().signal);
  expect(JSON.stringify(buildRequest(eventsOf("B"), { maxTokens: 1000 }))).not.toContain(SECRET);
});

test("a prepared summary that no longer brings the chat under the mark is left, and the chat compacts fresh", async () => {
  const { chat, beforeStep, ofType, replied, summaries } = setup();
  replied("one", 600);
  await until(() => ofType("context.prepared").length === 1);
  chat.exchange("two", 5000);
  await beforeStep();
  expect(summaries()).toBe(2);
  expect(ofType("context.compacted")[0]!.data).not.toHaveProperty("prepared");
});

test("nothing is prepared for a side question, a record, an agent chat, a chat with auto off, or a flavour with its own background work", async () => {
  const ownWork: Flavour = { ...summaryFlavour, id: "own", label: "Own", ownsBackground: true };
  const chats = [
    setup(small, { kind: "btw" }),
    setup(small, { kind: "imported" }),
    setup(small, { provider: "kiro" }),
    setup({ ...small, auto: false }),
    setup({ ...small, flavour: "own" }, {}, { flavours: [summaryFlavour, ownWork] }),
  ];
  for (const { replied, summaries, ofType } of chats) {
    replied("one", 700);
    await quiet();
    expect(summaries()).toBe(0);
    expect(ofType("context.prepared")).toHaveLength(0);
  }
});

test("a chat whose provider refuses background use is not prepared", async () => {
  const fake = createFakeLlm(() => ({ text: "<summary>S.</summary>" }));
  const llm: Llm = { ...fake, backgroundRefusal: () => "background use is off" };
  const { ofType, replied } = setup(small, {}, { llm });
  replied("one", 700);
  await quiet();
  expect(ofType("context.prepared")).toHaveLength(0);
});

test("a billed failure is stored, and the chat isn't prepared again until it compacts", async () => {
  let calls = 0;
  const llm = createFakeLlm(() => (calls++, { text: "" }));
  const { chat, ofType, replied, store } = setup(small, {}, { llm });
  replied("one", 600);
  await until(() => ofType("context.compaction_failed").length === 1);
  expect(ofType("context.compaction_failed")[0]!.data).toMatchObject({ by: "auto", reason: "the model wrote no summary", usage: { input: 20 } });
  const tries = calls;

  replied("two", 650);
  await quiet();
  expect(calls).toBe(tries);

  const through = ofType("msg.user")[1]!.id;
  const compacted = { how: "desk", by: "owner", through, model: "fake", content: [{ type: "text", text: "S." }], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, tokens: { before: 660, after: 100 } };
  store("context.compacted", compacted);
  replied("four", 650);
  await until(() => ofType("context.compaction_failed").length === 2);
});

// G557 offline: through the reply loop, its bus and its thread cache.
test("in a reply loop, the summary prepared after one step goes in at a later step's trigger", async () => {
  const probe: ToolDef = { name: "probe", description: "probe", inputSchema: { type: "object" }, parse: (input) => input, kind: "read", parallel: true, title: () => "probe", run: async () => ({ output: "ok" }) };
  // Each step streams for a while, as a real one does, so the listener runs beside it.
  const call = (input: number): FakeTurn => ({ text: "working", delayMs: 5, toolCalls: [{ name: "probe", input: {} }], usage: { input, output: 5, cacheRead: 0, cacheWrite: 0 } });
  const steps = [call(600), call(700), call(900), { text: "Done." }];
  const requests: LlmRequest[] = [];
  const isSummary = (request: LlmRequest) => (request.messages.at(-1)!.content as { text?: string }[]).some((block) => block.text?.startsWith(SUMMARY_PROMPT));
  let summaries = 0;
  const llm = createFakeLlm((request) => (isSummary(request) ? (summaries++, { text: "<summary>S.</summary>" }) : steps[requests.push(request) - 1]!));
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const created = { title: "T", model: "fake", effort: "medium", system: "s", workspace: home, tools: toApiTools([probe]) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data: created });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "go", clientId: "go" } });
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools: [probe], ownerRules: () => [{ tool: "*", effect: "allow" as const }], retryDelaysMs: [] });
  replies.start("t1");
  await until(() => !replies.isRunning("t1"));

  const ofType = (type: string) => threadEvents(db, "t1").filter((event) => event.type === type);
  expect(summaries).toBe(1);
  const [prepared] = ofType("context.prepared");
  expect(ofType("context.compacted")[0]!.data).toMatchObject({ by: "auto", prepared: prepared!.id });
  const first = requests.at(-1)!.messages[0]!.content as { text: string }[];
  expect(first[0]!.text.startsWith(SUMMARY_HEADER)).toBe(true);
});

test("in a reply loop, a step that jumps past the trigger with a tool that ends at once pays for one summary", async () => {
  const probe: ToolDef = { name: "probe", description: "probe", inputSchema: { type: "object" }, parse: (input) => input, kind: "read", parallel: true, title: () => "probe", run: async () => ({ output: "ok" }) };
  const call = (input: number): FakeTurn => ({ text: "working", toolCalls: [{ name: "probe", input: {} }], usage: { input, output: 5, cacheRead: 0, cacheWrite: 0 } });
  // Under the mark (560), then straight over the trigger (800) in one step.
  const steps = [call(100), call(900), { text: "Done." }];
  const requests: LlmRequest[] = [];
  const isSummary = (request: LlmRequest) => (request.messages.at(-1)!.content as { text?: string }[]).some((block) => block.text?.startsWith(SUMMARY_PROMPT));
  let summaries = 0;
  // A summary takes a while, as a real one does, so the listener's timer fires during it.
  const llm = createFakeLlm((request) => (isSummary(request) ? (summaries++, { text: "<summary>S.</summary>", delayMs: 20 }) : steps[requests.push(request) - 1]!));
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const created = { title: "T", model: "fake", effort: "medium", system: "s", workspace: home, tools: toApiTools([probe]) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data: created });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "go", clientId: "go" } });
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools: [probe], ownerRules: () => [{ tool: "*", effect: "allow" as const }], retryDelaysMs: [] });
  replies.start("t1");
  await until(() => !replies.isRunning("t1"));
  await Bun.sleep(50);

  expect(summaries).toBe(1);
  expect(threadEvents(db, "t1").filter((event) => event.type === "context.compacted")).toHaveLength(1);
});
