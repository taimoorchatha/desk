// Observational memory as a flavour of compaction
// (docs/spec/observational-memory.md, decision 4), on the fake model, which
// plays the observer itself (OMC).
import { expect, test } from "bun:test";
import { createBus } from "../../src/bus.ts";
import { tokensAfter, wholeCut } from "../../src/compaction/cut.ts";
import { type FlavourRun, summaryFlavour } from "../../src/compaction/flavours.ts";
import { runCompaction } from "../../src/compaction/run.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { SUMMARY_HEADER, summaryText } from "../../src/loop/compacted.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { type BackgroundSettings, startBackground } from "../../src/observe/background.ts";
import type { ObserveEventData } from "../../src/observe/events.ts";
import { createObservationalFlavour } from "../../src/observe/flavour.ts";
import { LOG_HEADER, observationLog, renderLog } from "../../src/observe/log.ts";
import { settingsSchema } from "../../src/settings/file.ts";
import type { AppendInput, EventData, Llm, LlmRequest } from "../../src/types.ts";
import { createChat, SUMMARY_MAX_TOKENS } from "../compaction/chat.ts";

const SETTINGS: BackgroundSettings = { flavour: "observational", observational: { condenseAt: 20_000 } };
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// A chat, the flavour wired to it as a desk's start wires it, and every
// request the model was sent.
function setup(llmFor: (llm: Llm) => Llm = (llm) => llm) {
  const chat = createChat();
  const seen: LlmRequest[] = [];
  // The fake plays the observer itself; anything else is asked for a summary.
  const fake = createFakeLlm(() => ({ text: "<summary>S.</summary>" }));
  const llm = llmFor({
    listModels: fake.listModels,
    stream(req, onEvent, signal) {
      seen.push(req);
      return fake.stream(req, onEvent, signal);
    },
  });
  const append = (...inputs: AppendInput[]) => {
    for (const input of inputs) chat.append(input.type, input.data, input.parent);
  };
  const flavour = createObservationalFlavour(() => SETTINGS);
  flavour.start!({ bus: createBus(), llm, append, eventsOf: () => chat.view() });
  return { chat, llm, seen, flavour, append };
}

// A pass over (from, through], as the background would have stored it.
function pass(chat: ReturnType<typeof createChat>, from: string | null, through: string, text = "- (12:00) [medium] A pass.") {
  const data: ObserveEventData["om.observed"] = { from, through, model: "fake", content: [{ type: "text", text: `Date: 2026-12-19\n${text}\nCurrent task: go on.`, citations: null }], usage: ZERO, tokens: 1 };
  return chat.append("om.observed", data);
}

// Seven exchanges, the kth request 3,000 × k tokens, each observed.
function observedChat(chat: ReturnType<typeof createChat>): string[] {
  const ends: string[] = [];
  for (let k = 1; k <= 7; k++) {
    const answer = chat.exchange(`q${k}`, 3000 * k);
    pass(chat, ends.at(-1) ?? null, answer.parent!, `- (12:00) [medium] Exchange ${k}.`);
    ends.push(answer.parent!);
  }
  return ends;
}

function wholeRun(chat: ReturnType<typeof createChat>, llm: Llm): FlavourRun {
  const view = chat.view();
  const cut = wholeCut(view);
  if ("refused" in cut) throw new Error(cut.refused);
  const request = buildRequest(view, { maxTokens: SUMMARY_MAX_TOKENS, endAt: cut.through });
  return { thread: "t1", view, through: cut.through, request, llm, signal: new AbortController().signal };
}

test("due once the word-for-word part reaches condenseAt, proposing the newest pass that keeps 20% of it", () => {
  const { chat, flavour, llm } = setup();
  const ends = observedChat(chat);

  expect(flavour.due!(chat.view(), 19_000, llm)).toBe(false);
  // 21,010 less the pinned 4: the fifth pass leaves 6,010 word for word, the sixth only 3,010.
  expect(flavour.due!(chat.view(), 21_010, llm)).toEqual({ through: ends[4] });
});

test("with no pass, or passes a whole condense behind, no proposal: the runner cuts it all", () => {
  const { chat, flavour, llm } = setup();
  chat.exchange("one", 21_000);
  expect(flavour.due!(chat.view(), 21_010, llm)).toEqual({});

  const behind = setup();
  const first = behind.chat.exchange("one", 3000);
  pass(behind.chat, null, first.parent!);
  behind.chat.exchange("two", 30_000);
  expect(behind.flavour.due!(behind.chat.view(), 30_010, behind.llm)).toEqual({});
});

test("write renders the log up to the cut with no model call when the passes reach it", async () => {
  const { chat, llm, seen, flavour } = setup();
  observedChat(chat);
  const run = wholeRun(chat, llm);

  const written = await flavour.write(run);

  expect(seen).toHaveLength(0);
  const text = renderLog(observationLog(chat.view(), run.through));
  const tokens = Math.ceil((SUMMARY_HEADER.length + 2 + text.length) / 3.5);
  expect(written).toEqual({ how: "desk", model: "fake", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage: ZERO, tokens });
  expect(text.startsWith(LOG_HEADER)).toBe(true);
  expect(text).toContain("Exchange 7.");
});

test("a condense point's tokens.after counts the rendered log its turn sends", async () => {
  const { chat, llm, flavour, append } = setup();
  observedChat(chat);
  const cut = wholeCut(chat.view());
  if ("refused" in cut) throw new Error(cut.refused);
  const deps = { llm, bus: createBus(), append, eventsOf: () => chat.view(), flavours: [summaryFlavour, flavour], retryDelaysMs: [] };

  await runCompaction(deps, { thread: "t1", by: "owner", flavour: "observational", signal: new AbortController().signal });

  const compacted = chat.view().at(-1)!.data as EventData["context.compacted"];
  const turn = Math.ceil((SUMMARY_HEADER.length + 2 + summaryText(compacted.content).length) / 3.5);
  expect(compacted.usage).toEqual(ZERO);
  expect(compacted.tokens.after).toBe(tokensAfter(cut, turn));
});

test("write observes the gap first, as one blocking pass stored before it returns", async () => {
  const { chat, llm, seen, flavour } = setup();
  const first = chat.exchange("one", 3000);
  pass(chat, null, first.parent!);
  chat.exchange("two", 6000);
  chat.exchange("three", 9000);
  const run = wholeRun(chat, llm);

  const written = await flavour.write(run);

  expect(seen).toHaveLength(1);
  expect(seen[0]!.system.split("\n")[0]).toBe("desk observer, version 1");
  const passes = chat.view().filter((event) => event.type === "om.observed");
  expect(passes.map((event) => event.data)).toMatchObject([{ through: first.parent }, { from: first.parent, through: run.through }]);
  expect(written).toMatchObject({ how: "desk", usage: ZERO });
  expect(JSON.stringify(written)).toContain("The fake observer read 4 items.");
});

test("a failing observer at the window's trigger falls back to the summary, and the chat condenses", async () => {
  const failing = (llm: Llm): Llm => ({
    listModels: llm.listModels,
    stream: (req, onEvent, signal) => (req.system.startsWith("desk observer") ? Promise.reject(new Error("observer down")) : llm.stream(req, onEvent, signal)),
  });
  const { chat, llm, flavour, append } = setup(failing);
  chat.exchange("one", 3000);
  chat.exchange("two", 6000);
  const deps = { llm, bus: createBus(), append, eventsOf: () => chat.view(), flavours: [summaryFlavour, flavour], retryDelaysMs: [] };

  const result = await runCompaction(deps, { thread: "t1", by: "auto", flavour: "observational", signal: new AbortController().signal });

  expect(result).toEqual({ outcome: "compacted" });
  const types = chat.view().map((event) => event.type).filter((type) => type.startsWith("context.") || type.startsWith("om."));
  expect(types).toEqual(["om.failed", "context.compaction_failed", "context.compacted"]);
  expect(chat.view().at(-1)!.data).not.toHaveProperty("flavour");
});

test("after the fallback summary, the next condense's log still covers what only the summary held", async () => {
  let observerDown = false;
  const flaky = (llm: Llm): Llm => ({
    listModels: llm.listModels,
    stream: (req, onEvent, signal) => (observerDown && req.system.startsWith("desk observer") ? Promise.reject(new Error("observer down")) : llm.stream(req, onEvent, signal)),
  });
  const { chat, llm, seen, flavour, append } = setup(flaky);
  const bus = createBus();
  const background = startBackground({ bus, llm, append, eventsOf: () => chat.view(), settings: () => ({ flavour: "observational", observational: { observeEvery: 2000 } }), retryDelaysMs: [] });
  const say = async (text: string, input: number) => {
    bus.publish({ type: "event", event: chat.exchange(text, input) });
    await background.idle();
  };
  const deps = { llm, bus: createBus(), append, eventsOf: () => chat.view(), flavours: [summaryFlavour, flavour], retryDelaysMs: [] };
  const condense = () => runCompaction(deps, { thread: "t1", by: "auto", flavour: "observational", signal: new AbortController().signal });

  await say("one, observed", 3000);
  observerDown = true;
  for (const [k, text] of ["two", "three, only the summary holds it", "four"].entries()) await say(text, 6000 + 3000 * k);
  await condense();
  expect(chat.view().at(-1)!.data).not.toHaveProperty("flavour");

  observerDown = false;
  for (let k = 1; k <= 4; k++) await say(`after ${k}`, 5000 + 3000 * k);
  await condense();

  const compacted = chat.view().at(-1)!.data as EventData["context.compacted"];
  expect(compacted.flavour).toBe("observational");
  // The passes in its log run from the chat's start to its cut with no hole.
  let reached: string | null = null;
  for (const used of observationLog(chat.view(), compacted.through).passes) {
    const data = used.data as ObserveEventData["om.observed"];
    expect(data.from).toBe(reached);
    reached = data.through;
  }
  expect(reached).toBe(compacted.through);
  const observerRead = seen.filter((req) => req.system.startsWith("desk observer")).map((req) => JSON.stringify(req.messages));
  expect(observerRead.some((read) => read.includes("three, only the summary holds it"))).toBe(true);
});

test("a condense point's pass waits for the chat's background pass: one observer call at a time, no stretch twice", async () => {
  let open = 0;
  let most = 0;
  const slow = (llm: Llm): Llm => ({
    listModels: llm.listModels,
    async stream(req, onEvent, signal) {
      open++;
      most = Math.max(most, open);
      await Bun.sleep(100);
      open--;
      return llm.stream(req, onEvent, signal);
    },
  });
  const { chat, llm, seen, append } = setup(slow);
  const bus = createBus();
  const flavour = createObservationalFlavour(() => ({ flavour: "observational", observational: { observeEvery: 2000 } }));
  flavour.start!({ bus, llm, append, eventsOf: () => chat.view() });
  const first = chat.exchange("one", 3000);
  bus.publish({ type: "event", event: first });
  await Bun.sleep(20);
  const second = chat.exchange("two", 6000);
  bus.publish({ type: "event", event: second });
  const deps = { llm, bus: createBus(), append, eventsOf: () => chat.view(), flavours: [summaryFlavour, flavour], retryDelaysMs: [] };

  expect(await runCompaction(deps, { thread: "t1", by: "owner", flavour: "observational", signal: new AbortController().signal })).toEqual({ outcome: "compacted" });
  await Bun.sleep(50);
  for (let i = 0; i < 100 && open > 0; i++) await Bun.sleep(10);

  expect(most).toBe(1);
  expect(seen).toHaveLength(2);
  const passes = chat.view().filter((event) => event.type === "om.observed");
  expect(passes.map((event) => event.data)).toMatchObject([
    { from: null, through: first.parent },
    { from: first.parent, through: second.parent },
  ]);
});

test("an early condense whose observer fails stores its failure, and no summary is written in its place", async () => {
  const failing = (llm: Llm): Llm => ({
    listModels: llm.listModels,
    stream: (req, onEvent, signal) => (req.system.startsWith("desk observer") ? Promise.reject(new Error("observer down")) : llm.stream(req, onEvent, signal)),
  });
  const { chat, llm, seen, flavour, append } = setup(failing);
  chat.exchange("one", 3000);
  chat.exchange("two", 6000);
  const deps = { llm, bus: createBus(), append, eventsOf: () => chat.view(), flavours: [summaryFlavour, flavour], retryDelaysMs: [] };

  const result = await runCompaction(deps, { thread: "t1", by: "auto", early: true, flavour: "observational", signal: new AbortController().signal });

  expect(result).toEqual({ outcome: "failed" });
  const types = chat.view().map((event) => event.type).filter((type) => type.startsWith("context.") || type.startsWith("om."));
  expect(types).toEqual(["om.failed", "context.compaction_failed"]);
  expect(seen.filter((req) => !req.system.startsWith("desk observer"))).toHaveLength(0);
});

const refused = (llm: Llm): Llm => ({ ...llm, backgroundRefusal: () => "background use is off" });

test("never due while the observer may not run, or is paused after three failures", () => {
  const off = setup(refused);
  off.chat.exchange("one", 21_000);
  expect(off.flavour.due!(off.chat.view(), 21_010, off.llm)).toBe(false);

  const { chat, flavour, llm, append } = setup();
  chat.exchange("one", 21_000);
  expect(flavour.due!(chat.view(), 21_010, llm)).toEqual({});
  for (let k = 0; k < 3; k++) append({ thread: "t1", type: "om.failed", data: { what: "observe", reason: "observer down", model: "fake" } });
  expect(flavour.due!(chat.view(), 21_010, llm)).toBe(false);
});

test("the owner's /compact on a chat whose observer may not run condenses with the summary", async () => {
  const { chat, llm, flavour, append } = setup(refused);
  chat.exchange("one", 3000);
  chat.exchange("two", 6000);
  const deps = { llm, bus: createBus(), append, eventsOf: () => chat.view(), flavours: [summaryFlavour, flavour], retryDelaysMs: [] };

  const result = await runCompaction(deps, { thread: "t1", by: "owner", flavour: "observational", signal: new AbortController().signal });

  expect(result).toEqual({ outcome: "compacted" });
  const types = chat.view().map((event) => event.type).filter((type) => type.startsWith("context.") || type.startsWith("om."));
  expect(types).toEqual(["context.compacted"]);
  expect(chat.view().at(-1)!.data).not.toHaveProperty("flavour");
});

test("/compact N% uses the passes up to its cut, and the next request starts from the log", async () => {
  const { chat, llm, seen, flavour, append } = setup();
  const ends = observedChat(chat);
  const deps = { llm, bus: createBus(), append, eventsOf: () => chat.view(), flavours: [summaryFlavour, flavour], retryDelaysMs: [] };

  await runCompaction(deps, { thread: "t1", by: "owner", percent: 40, flavour: "observational", signal: new AbortController().signal });

  expect(seen).toHaveLength(0);
  const compacted = chat.view().at(-1)!.data as EventData["context.compacted"];
  // 40% of the 21,006 condensable tokens: the second request end, at 6,000.
  expect(compacted).toMatchObject({ through: ends[1], flavour: "observational", percent: 40 });
  const first = buildRequest(chat.view(), { maxTokens: 1000 }).messages[0]!;
  const text = (first.content as { text: string }[])[0]!.text;
  expect(text).toBe(`${SUMMARY_HEADER}\n\n${renderLog(observationLog(chat.view(), ends[1]))}`);
  expect(text).toContain("Exchange 2.");
  expect(text).not.toContain("Exchange 3.");
});

test("a desk whose start never ran can't write, so the runner's fallback takes over", async () => {
  const { chat } = setup();
  chat.exchange("one", 3000);
  const flavour = createObservationalFlavour(() => SETTINGS);

  expect(await flavour.write(wholeRun(chat, createFakeLlm([])))).toEqual({ failed: "observational memory isn't running in this desk" });
});

test("settings.json's observational block is checked at its bounds", () => {
  const good = { observeEvery: 2000, condenseAt: 20_000, keepRaw: 0.5, reflectAt: 10_000, model: { provider: "anthropic", model: "claude-haiku-5-5" }, promote: "never" };
  expect(settingsSchema.safeParse({ observational: good }).success).toBe(true);
  for (const bad of [{ observeEvery: 1999 }, { observeEvery: 50_001 }, { condenseAt: 19_999 }, { keepRaw: 0.05 }, { keepRaw: 0.6 }, { reflectAt: 9999 }, { promote: "always" }, { model: { model: "x" } }]) {
    expect(settingsSchema.safeParse({ observational: bad }).success).toBe(false);
  }
});
