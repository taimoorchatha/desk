// Automatic compaction's check before each step (docs/spec/compaction.md, decisions 6 and 17).
import { expect, test } from "bun:test";
import { type CompactionSettings, createCompactions, THRASHING, triggerTokens } from "../../src/compaction/auto.ts";
import { type Flavour, summaryFlavour } from "../../src/compaction/flavours.ts";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import type { AppendInput, EventData, Llm, StoredEvent } from "../../src/types.ts";
import { createChat } from "./chat.ts";

// A window of 1,000 tokens: the trigger is at 800.
const small: CompactionSettings = { windows: { fake: 1000 } };

// A chat, the check wired to it, and how many summaries the model was asked for.
function setup(settings: CompactionSettings = small, created: Record<string, unknown> = {}, opts: { llm?: Llm; flavours?: Flavour[]; now?: () => number } = {}) {
  const chat = createChat(created);
  let summaries = 0;
  const llm =
    opts.llm ??
    createFakeLlm(() => {
      summaries++;
      return { text: "<summary>S.</summary>" };
    });
  const append = (...inputs: AppendInput[]) => {
    for (const input of inputs) chat.append(input.type, input.data, input.parent);
  };
  const compactions = createCompactions({ llm, bus: createBus(), append, eventsOf: () => chat.view(), settings: () => settings, flavours: opts.flavours, now: opts.now });
  const execution = { executionId: "e1" };
  const beforeStep = (run = execution) => compactions.beforeStep("t1", run, new AbortController().signal);
  const ofType = (type: string) => chat.view().filter((event) => event.type === type);
  return { chat, beforeStep, ofType, summaries: () => summaries };
}

test("the trigger is the smaller of the share of the window and the ceiling", () => {
  expect(triggerTokens(200_000, {})).toBe(160_000);
  expect(triggerTokens(1_000_000, {})).toBe(400_000);
  expect(triggerTokens(1000, { at: 0.5 })).toBe(500);
  expect(triggerTokens(1_000_000, { maxTokens: 100_000 })).toBe(100_000);
});

test("under the trigger nothing happens; at it, the chat compacts as auto, in this execution", async () => {
  const { chat, beforeStep, ofType, summaries } = setup();
  chat.exchange("one", 100);
  chat.exchange("two", 700);
  await beforeStep();
  expect(summaries()).toBe(0);

  chat.exchange("three", 900);
  expect(await beforeStep()).toEqual({ stored: true });
  const [compacted] = ofType("context.compacted");
  expect(compacted!.data).toMatchObject({ how: "desk", by: "auto", executionId: "e1" });
  expect(summaries()).toBe(1);
});

test("an unknown window means no automatic compaction; settings' windows name one", async () => {
  const unknown = setup({}, { model: "mystery" });
  unknown.chat.exchange("one", 900_000);
  await unknown.beforeStep();
  expect(unknown.ofType("context.compacted")).toHaveLength(0);

  const named = setup({ windows: { mystery: 1000 } }, { model: "mystery" });
  named.chat.exchange("one", 900);
  await named.beforeStep();
  expect(named.ofType("context.compacted")).toHaveLength(1);
});

test("the model list gives the window, and is read again only after 10 minutes", async () => {
  let lists = 0;
  const fake = createFakeLlm(() => ({ text: "<summary>S.</summary>" }));
  const llm: Llm = { ...fake, listModels: async () => (lists++, [{ id: "fake", name: "fake", contextWindow: 1000, efforts: [] }]) };
  let clock = 0;
  const { chat, beforeStep, ofType } = setup({}, {}, { llm, now: () => clock });
  chat.exchange("one", 100);
  await beforeStep();
  await beforeStep();
  expect(lists).toBe(1);

  chat.exchange("two", 900);
  clock += 10 * 60_000;
  await beforeStep();
  expect(lists).toBe(2);
  expect(ofType("context.compacted")).toHaveLength(1);
});

test("a model list that fails is asked again 30 seconds later, not 10 minutes", async () => {
  let lists = 0;
  const fake = createFakeLlm(() => ({ text: "<summary>S.</summary>" }));
  const listed = [{ id: "fake", name: "fake", contextWindow: 1000, efforts: [] }];
  const llm: Llm = { ...fake, listModels: async () => (++lists === 1 ? Promise.reject(new Error("network blip")) : listed) };
  let clock = 0;
  const { chat, beforeStep, ofType } = setup({}, {}, { llm, now: () => clock });
  chat.exchange("one", 990);
  await beforeStep();
  clock += 10_000;
  await beforeStep();
  expect(lists).toBe(1);
  expect(ofType("context.compacted")).toHaveLength(0);

  clock += 20_000;
  await beforeStep();
  expect(lists).toBe(2);
  expect(ofType("context.compacted")).toHaveLength(1);
});

test("two chats that step while the model list is read share that one read", async () => {
  let lists = 0;
  const gate = Promise.withResolvers<void>();
  const fake = createFakeLlm(() => ({ text: "<summary>S.</summary>" }));
  const listed = [{ id: "fake", name: "fake", contextWindow: 1000, efforts: [] }];
  const llm: Llm = { ...fake, listModels: async () => (lists++, await gate.promise, listed) };
  const chats = { a: createChat(), b: createChat() };
  const append = (...inputs: AppendInput[]) => {
    for (const input of inputs) chats[input.thread as "a" | "b"].append(input.type, input.data, input.parent);
  };
  const compactions = createCompactions({ llm, bus: createBus(), append, eventsOf: (thread) => chats[thread as "a" | "b"].view(), settings: () => ({}) });
  chats.a.exchange("one", 990);
  chats.b.exchange("one", 990);
  const first = compactions.beforeStep("a", { executionId: "e1" }, new AbortController().signal);
  const second = compactions.beforeStep("b", { executionId: "e2" }, new AbortController().signal);
  gate.resolve();

  expect(await Promise.all([first, second])).toEqual([{ stored: true }, { stored: true }]);
  expect(lists).toBe(1);
});

test("side questions are skipped, and a refused cut writes nothing and asks no model", async () => {
  const btw = setup(small, { kind: "btw" });
  btw.chat.exchange("one", 900);
  await btw.beforeStep();
  expect(btw.summaries()).toBe(0);

  // One message alone over the trigger, with no reply yet: nothing to compact.
  const first = setup({ windows: { fake: 300 } });
  first.chat.ask("x".repeat(1000));
  expect(await first.beforeStep()).toEqual({ stored: false });
  expect(first.summaries()).toBe(0);
  expect(first.chat.view().map((event) => event.type)).toEqual(["thread.created", "msg.user"]);
});

test("the chat's compaction.chat_set wins over settings.json, field by field", async () => {
  const offInSettings = setup({ ...small, auto: false });
  offInSettings.chat.append("compaction.chat_set", { auto: true });
  offInSettings.chat.append("compaction.chat_set", { flavour: "summary" });
  offInSettings.chat.exchange("one", 900);
  await offInSettings.beforeStep();
  expect(offInSettings.ofType("context.compacted")).toHaveLength(1);

  const offForChat = setup(small);
  offForChat.chat.append("compaction.chat_set", { auto: false });
  offForChat.chat.exchange("one", 900);
  await offForChat.beforeStep();
  expect(offForChat.summaries()).toBe(0);
});

test("after Undo, auto pauses until the owner compacts again, unless pauseAfterUndo is off", async () => {
  const paused = setup(small);
  paused.chat.exchange("one", 900);
  await paused.beforeStep();
  const [compacted] = paused.ofType("context.compacted");
  paused.chat.append("context.compaction_undone", { compaction: compacted!.id });
  paused.chat.exchange("two", 900);
  await paused.beforeStep({ executionId: "e2" });
  expect(paused.ofType("context.compacted")).toHaveLength(1);

  const unpaused = setup({ ...small, pauseAfterUndo: false });
  unpaused.chat.exchange("one", 900);
  await unpaused.beforeStep();
  const [first] = unpaused.ofType("context.compacted");
  unpaused.chat.append("context.compaction_undone", { compaction: first!.id });
  unpaused.chat.exchange("two", 900);
  await unpaused.beforeStep({ executionId: "e2" });
  expect(unpaused.ofType("context.compacted")).toHaveLength(2);
});

test("right after a compaction, its estimate stands in for the reply before it", async () => {
  const { chat, beforeStep, summaries } = setup();
  const one = chat.exchange("one", 300);
  chat.exchange("two", 900);
  // The owner's /compact 40%: everything up to "one" condensed, ≈ 600 tokens left.
  const data: Partial<EventData["context.compacted"]> = { how: "desk", by: "owner", through: one.parent!, percent: 40, tokens: { before: 910, after: 600 } };
  chat.append("context.compacted", { ...data, model: "fake", content: [{ type: "text", text: "S." }], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });
  chat.ask("go on");
  await beforeStep();
  expect(summaries()).toBe(0);
});

test("the fourth time one execution reaches the trigger, it ends with the thrashing error", async () => {
  const { chat, beforeStep, ofType } = setup();
  for (const text of ["one", "two", "three"]) {
    chat.exchange(text, 900);
    expect(await beforeStep()).toEqual({ stored: true });
  }
  chat.exchange("four", 900);
  expect(await beforeStep()).toEqual({ stored: false, error: THRASHING });
  expect(ofType("context.compacted")).toHaveLength(3);

  // The count is per execution.
  expect(await beforeStep({ executionId: "e2" })).toEqual({ stored: true });
  expect(ofType("context.compacted")).toHaveLength(4);
});

test("early condenses never count toward the thrashing guard; only the trigger does", async () => {
  const early: Flavour = { ...summaryFlavour, id: "early", label: "Early", due: (_view: StoredEvent[], estimate: number) => estimate > 100 && {} };
  const { chat, beforeStep, ofType } = setup({ ...small, flavour: "early" }, {}, { flavours: [summaryFlavour, early] });
  for (let k = 1; k <= 5; k++) {
    chat.exchange(`step ${k}`, 200);
    expect(await beforeStep()).toEqual({ stored: true });
  }
  expect(ofType("context.compacted")).toHaveLength(5);

  for (const text of ["one", "two", "three"]) {
    chat.exchange(text, 900);
    expect(await beforeStep()).toEqual({ stored: true });
  }
  chat.exchange("four", 900);
  expect(await beforeStep()).toEqual({ stored: false, error: THRASHING });
});

test("a failed early condense isn't tried again in that execution, but the trigger still compacts", async () => {
  let writes = 0;
  const early: Flavour = { id: "early", label: "Early", due: (_view: StoredEvent[], estimate: number) => estimate > 100 && {}, write: async () => (writes++, { failed: "no notes" }) };
  const { chat, beforeStep, ofType, summaries } = setup({ ...small, flavour: "early" }, {}, { flavours: [summaryFlavour, early] });
  chat.exchange("one", 200);
  expect(await beforeStep()).toEqual({ stored: true });
  expect(ofType("context.compaction_failed")).toHaveLength(1);
  expect(summaries()).toBe(0);

  chat.exchange("two", 300);
  expect(await beforeStep()).toEqual({ stored: false });
  expect(writes).toBe(1);

  // At the trigger the flavour is tried once more, then the summary stands in.
  chat.exchange("three", 900);
  expect(await beforeStep()).toEqual({ stored: true });
  expect(ofType("context.compaction_failed")).toHaveLength(2);
  expect(ofType("context.compacted")).toHaveLength(1);
  expect(summaries()).toBe(1);
});

test("a failed automatic compaction is stored, and not tried again in that execution", async () => {
  let calls = 0;
  const llm = createFakeLlm(() => (calls++, { text: "" }));
  const { chat, beforeStep, ofType } = setup(small, {}, { llm });
  chat.exchange("one", 900);
  // A failure may have billed tokens too, so it counts as stored.
  expect(await beforeStep()).toEqual({ stored: true });
  expect(ofType("context.compaction_failed")[0]!.data).toMatchObject({ by: "auto", executionId: "e1", reason: "the model wrote no summary" });
  const tries = calls;

  chat.exchange("two", 900);
  await beforeStep();
  expect(calls).toBe(tries);
  await beforeStep({ executionId: "e2" });
  expect(calls).toBeGreaterThan(tries);
});

test("a flavour that is due compacts before the trigger, and the chat's flavour writes it", async () => {
  let started = 0;
  const early: Flavour = { ...summaryFlavour, id: "early", label: "Early", due: (_view: StoredEvent[], estimate: number) => estimate > 100 && {}, start: () => void started++ };
  const { chat, beforeStep, ofType } = setup({ ...small, flavour: "early" }, {}, { flavours: [summaryFlavour, early] });
  expect(started).toBe(1);
  chat.exchange("one", 50);
  await beforeStep();
  expect(ofType("context.compacted")).toHaveLength(0);

  chat.exchange("two", 200);
  await beforeStep();
  expect(ofType("context.compacted")[0]!.data).toMatchObject({ flavour: "early", by: "auto" });
});

test("an early condense cuts where the flavour proposes, if that ends a request the chat sent", async () => {
  let proposal: string | undefined;
  const early: Flavour = { ...summaryFlavour, id: "early", label: "Early", due: (_view: StoredEvent[], estimate: number) => estimate > 100 && { through: proposal } };
  const { chat, beforeStep, ofType } = setup({ ...small, flavour: "early" }, {}, { flavours: [summaryFlavour, early] });
  const first = chat.exchange("one", 50);
  chat.exchange("two", 200);
  proposal = first.parent;
  await beforeStep();
  expect(ofType("context.compacted").map((event) => (event.data as EventData["context.compacted"]).through)).toEqual([first.parent!]);

  // A message no reply answered yet ends no request the chat sent: decision 3's cut.
  chat.exchange("three", 300);
  const unanswered = chat.ask("four");
  proposal = unanswered.id;
  await beforeStep();
  expect(ofType("context.compacted").map((event) => (event.data as EventData["context.compacted"]).through)).toEqual([first.parent!, ofType("msg.assistant").at(-1)!.parent!]);
});

// A reply written under a withdrawn summary reports the compacted request's
// size, but the next request sends the whole history again.
test("after an Undo or a redacted summary, the size counts the history the summary stood in for", async () => {
  for (const withdraw of ["undo", "redact"]) {
    const { chat, beforeStep, ofType } = setup({ ...small, pauseAfterUndo: false });
    chat.exchange("one", 400);
    chat.exchange("two", 900);
    await beforeStep();
    const [compacted] = ofType("context.compacted");
    chat.exchange("three", 150);
    if (withdraw === "undo") chat.append("context.compaction_undone", { compaction: compacted!.id });
    else chat.append("event.redacted", { target: compacted!.id });
    chat.ask("four");

    expect(await beforeStep({ executionId: "e2" })).toEqual({ stored: true });
    expect(ofType("context.compacted")).toHaveLength(2);
  }
});

// The check runs before every step, so its work must follow what was added
// since the last step, not the chat's whole history (invariant 5).
test("the check before each step reads only the events added since the last one", async () => {
  const visitsAfterGrowing = async (exchanges: number) => {
    let visits = 0;
    const events: StoredEvent[] = [];
    const view = new Proxy(events, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) visits++;
        return Reflect.get(target, key, receiver);
      },
    });
    const compactions = createCompactions({ llm: createFakeLlm([]), bus: createBus(), append: () => {}, eventsOf: () => view, settings: () => ({ windows: { fake: 10_000_000 } }) });
    const step = () => compactions.beforeStep("t1", { executionId: "e1" }, new AbortController().signal);
    const chat = createChat();
    for (let i = 0; i < exchanges; i++) chat.exchange(`question ${i}`, 100);
    events.push(...chat.view());
    await step();
    chat.exchange("one more", 100);
    events.push(...chat.view().slice(events.length));
    visits = 0;
    await step();
    return visits;
  };

  const short = await visitsAfterGrowing(10);
  const long = await visitsAfterGrowing(300);
  expect(long).toBe(short);
});

test("the window follows a model change, and the newest choice wins by thread order on a copy", async () => {
  const changed = setup({ windows: { other: 1000 } });
  changed.chat.append("thread.model_changed", { model: "other" });
  changed.chat.exchange("one", 900);
  await changed.beforeStep();
  expect(changed.ofType("context.compacted")).toHaveLength(1);

  // A copy may store the owner's later choice first.
  const chat = createChat();
  chat.append("compaction.chat_set", { auto: false });
  chat.append("compaction.chat_set", { auto: true });
  chat.exchange("one", 900);
  const view = chat.view();
  const [off, on] = [view[1]!, view[2]!];
  view[1] = on;
  view[2] = off;
  const append = (...inputs: AppendInput[]) => {
    for (const input of inputs) chat.append(input.type, input.data, input.parent);
  };
  const compactions = createCompactions({ llm: createFakeLlm(() => ({ text: "<summary>S.</summary>" })), bus: createBus(), append, eventsOf: () => view, settings: () => small });
  expect(await compactions.beforeStep("t1", { executionId: "e1" }, new AbortController().signal)).toEqual({ stored: true });
});
