// Background observer passes (docs/spec/observational-memory.md, decision 6),
// on the fake model, which plays the observer itself (OMC).
import { expect, test } from "bun:test";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { SUMMARY_HEADER } from "../../src/loop/compacted.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { type BackgroundSettings, startBackground, unobserved } from "../../src/observe/background.ts";
import type { ObserveEventData } from "../../src/observe/events.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { AppendInput, Llm, LlmRequest, StoredEvent } from "../../src/types.ts";

const ON = { observational: { observeEvery: 2000 } };

// A desk's log with several chats, publishing what it stores as the reply loop does.
function setup(settings: BackgroundSettings = ON, wrap: (llm: Llm) => Llm = (llm) => llm) {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const bus = createBus();
  const observerCalls: LlmRequest[] = [];
  const fake = createFakeLlm([]);
  const llm = wrap({
    listModels: fake.listModels,
    stream(req, onEvent, signal) {
      observerCalls.push(req);
      return fake.stream(req, onEvent, signal);
    },
  });

  function append(...inputs: AppendInput[]): StoredEvent[] {
    const events = inputs.map((input) => appendEvent(db, "node-a", clock, input));
    for (const event of events) bus.publish({ type: "event", event });
    return events;
  }
  const one = (thread: string, type: string, data: unknown, parent?: string) => append({ thread, type, data, parent })[0]!;

  function chat(thread: string, created: Record<string, unknown> = {}, flavour: string | undefined = "observational") {
    one(thread, "thread.created", { title: "T", model: "fake", effort: "high", system: "Be brief.", ...created });
    if (flavour) one(thread, "compaction.chat_set", { flavour });
  }

  // A question and its answer, whose request was `input` tokens.
  function exchange(thread: string, text: string, input: number): StoredEvent {
    const asked = one(thread, "msg.user", { text, clientId: `${thread}-${text}` });
    const usage = { input, output: 10, cacheRead: 0, cacheWrite: 0 };
    return one(thread, "msg.assistant", { executionId: "e1", model: "fake", content: [{ type: "text", text: `answer to ${text}`, citations: null }], stopReason: "end_turn", usage }, asked.id);
  }

  const view = (thread: string) => threadEvents(db, thread);
  const passes = (thread: string) => view(thread).filter((event) => event.type === "om.observed");
  const background = startBackground({ bus, llm, append, eventsOf: view, settings: () => settings, retryDelaysMs: [] });
  return { db, one, chat, exchange, view, passes, observerCalls, idle: background.idle };
}

test("a pass runs once observeEvery tokens are unobserved, sized from the replies' usage", async () => {
  const desk = setup();
  desk.chat("a");
  desk.exchange("a", "one", 1000);
  await desk.idle();
  expect(desk.passes("a")).toHaveLength(0);

  const second = desk.exchange("a", "two", 2600);
  await desk.idle();
  expect(desk.passes("a").map((pass) => pass.data)).toMatchObject([{ from: null, through: second.parent }]);

  // 1,000 more tokens since that pass: not yet.
  desk.exchange("a", "three", 3600);
  await desk.idle();
  expect(desk.passes("a")).toHaveLength(1);

  const fourth = desk.exchange("a", "four", 4700);
  await desk.idle();
  expect(desk.passes("a").map((pass) => pass.data)).toMatchObject([{ through: second.parent }, { from: second.parent, through: fourth.parent }]);
  const data = desk.passes("a")[1]!.data as ObserveEventData["om.observed"];
  expect(data.tokens).toBe(4700 - 2600);
});

test("after a compaction, the stretch starts at its cut and sizes the new chain past its turn", () => {
  const desk = setup();
  desk.chat("a");
  const first = desk.exchange("a", "one", 5000);
  const text = "Notes.";
  const compacted = { how: "desk", by: "auto", through: first.parent, model: "fake", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, tokens: { before: 5010, after: 100 } };
  // The passes reached its cut, as an OM condense point leaves them.
  desk.one("a", "om.observed", { from: null, through: first.parent, model: "fake", content: [{ type: "text", text: "- (12:00) [medium] One.", citations: null }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, tokens: 5000 });
  desk.one("a", "context.compacted", compacted);
  // Every request in the new chain sends the pinned system prompt and the
  // compaction's turn before anything word for word.
  const pinned = Math.ceil("Be brief.[]".length / 3.5);
  const base = pinned + Math.ceil(`${SUMMARY_HEADER}\n\n${text}`.length / 3.5);

  desk.exchange("a", "two", base + 1900);
  expect(unobserved(desk.view("a"), 2000)).toBeUndefined();
  const latest = desk.exchange("a", "three", base + 2500);
  expect(unobserved(desk.view("a"), 2000)).toEqual({ from: first.parent!, through: latest.parent! });
});

test("after a summary the passes hadn't reached, the next pass starts where they stop, at once", () => {
  const desk = setup();
  desk.chat("a");
  const first = desk.exchange("a", "one", 3000);
  desk.one("a", "om.observed", { from: null, through: first.parent, model: "fake", content: [{ type: "text", text: "- (12:00) [medium] One.", citations: null }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, tokens: 3000 });
  desk.exchange("a", "two", 6000);
  const third = desk.exchange("a", "three", 9000);
  const summary = { how: "desk", by: "auto", through: third.parent, model: "fake", content: [{ type: "text", text: "S.", citations: null }], stopReason: "end_turn", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, tokens: { before: 9010, after: 100 } };
  desk.one("a", "context.compacted", summary);

  // Far under observeEvery since the summary's cut, yet due.
  const fourth = desk.exchange("a", "four", 200);
  expect(unobserved(desk.view("a"), 2000)).toEqual({ from: first.parent!, through: fourth.parent! });

  // With no pass at all, from the chat's start.
  const fresh = setup();
  fresh.chat("b");
  const answer = fresh.exchange("b", "one", 3000);
  fresh.one("b", "context.compacted", { ...summary, through: answer.parent });
  const next = fresh.exchange("b", "two", 200);
  expect(unobserved(fresh.view("b"), 2000)).toEqual({ from: null, through: next.parent! });
});

test("one pass per chat at a time, two across desk, and a reply during a pass is looked at after it", async () => {
  let open = 0;
  let most = 0;
  const gate = Promise.withResolvers<void>();
  const slow = (llm: Llm): Llm => ({
    listModels: llm.listModels,
    async stream(req, onEvent, signal) {
      open++;
      most = Math.max(most, open);
      await gate.promise;
      open--;
      return llm.stream(req, onEvent, signal);
    },
  });
  const desk = setup(ON, slow);
  for (const thread of ["a", "b", "c"]) {
    desk.chat(thread);
    desk.exchange(thread, "one", 3000);
  }
  await Bun.sleep(20);
  expect(open).toBe(2);
  const later = desk.exchange("a", "two", 6000);
  gate.resolve();
  await desk.idle();

  expect(most).toBe(2);
  expect(desk.passes("b")).toHaveLength(1);
  expect(desk.passes("c")).toHaveLength(1);
  expect(desk.passes("a").map((pass) => (pass.data as ObserveEventData["om.observed"]).through).at(-1)).toBe(later.parent!);
});

test("no pass for side questions, records, agent chats, workflow agents or chats on Summary", async () => {
  const desk = setup({ flavour: "observational", observational: { observeEvery: 2000 } });
  desk.chat("btw", { kind: "btw" });
  desk.chat("record", { kind: "imported" });
  desk.chat("agent", { provider: "codex" });
  desk.chat("workflow", { parent: { thread: "p", by: "workflow", depth: 1 } });
  desk.chat("summary", {}, "summary");
  desk.chat("default", {}, undefined);
  for (const thread of ["btw", "record", "agent", "workflow", "summary", "default"]) desk.exchange(thread, "one", 3000);
  await desk.idle();

  for (const thread of ["btw", "record", "agent", "workflow", "summary"]) expect(desk.passes(thread)).toHaveLength(0);
  // Every chat's default is observational memory here, so the chat that never chose is observed.
  expect(desk.passes("default")).toHaveLength(1);
});

test("a provider whose background use is off is never sent a pass", async () => {
  const refusing = (llm: Llm): Llm => ({ ...llm, backgroundRefusal: () => "background use is off" });
  const desk = setup(ON, refusing);
  desk.chat("a");
  desk.exchange("a", "one", 3000);
  await desk.idle();

  expect(desk.observerCalls).toHaveLength(0);
  expect(desk.view("a").filter((event) => event.type.startsWith("om."))).toHaveLength(0);
});

test("three failed passes in a row pause the chat's passes", async () => {
  const desk = setup();
  desk.chat("a");
  for (let i = 0; i < 3; i++) desk.one("a", "om.failed", { what: "observe", reason: "timed out" });
  desk.exchange("a", "one", 3000);
  await desk.idle();

  expect(desk.observerCalls).toHaveLength(0);
});

test("a pass leaves the chat's next request byte for byte as it was", async () => {
  const desk = setup();
  desk.chat("a");
  desk.exchange("a", "one", 3000);
  const before = JSON.stringify(buildRequest(desk.view("a").filter((event) => !event.type.startsWith("om.")), { maxTokens: 1000 }));
  await desk.idle();

  expect(desk.passes("a")).toHaveLength(1);
  expect(JSON.stringify(buildRequest(desk.view("a"), { maxTokens: 1000 }))).toBe(before);
});

test("a pass in flight when the package goes off keeps its notes but starts no reflection", async () => {
  // reflectAt 1: any notes at all are over it, so a reflection is due after every pass.
  const settings: BackgroundSettings = { observational: { observeEvery: 2000, reflectAt: 1 } };
  const asked = Promise.withResolvers<void>();
  const flipped = Promise.withResolvers<void>();
  const waitsForTheSwitch = (llm: Llm): Llm => ({
    ...llm,
    async stream(req, onEvent, signal) {
      if (req.system.startsWith("desk observer")) {
        asked.resolve();
        await flipped.promise;
      }
      return llm.stream(req, onEvent, signal);
    },
  });
  const desk = setup(settings, waitsForTheSwitch);
  desk.chat("a");
  desk.exchange("a", "one", 3000);
  await asked.promise;
  settings.disabledPackages = ["observe"];
  flipped.resolve();
  await desk.idle();

  expect(desk.passes("a")).toHaveLength(1);
  const isReflector = (req: LlmRequest) => req.system.startsWith("desk reflector");
  expect(desk.observerCalls.filter(isReflector)).toHaveLength(0);
  expect(desk.view("a").filter((event) => event.type === "om.reflected")).toHaveLength(0);
});
