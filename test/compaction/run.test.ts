// Writing a compaction: the summary flavour and the runner (docs/spec/compaction.md, decisions 5 and 18).
import { expect, test } from "bun:test";
import { NOT_COMPACTED, wholeCut } from "../../src/compaction/cut.ts";
import { builtinFlavours, type Flavour, findFlavour, type FlavourRun, summaryFlavour } from "../../src/compaction/flavours.ts";
import { SUMMARY_PROMPT } from "../../src/compaction/prompt.ts";
import { type RunDeps, runCompaction } from "../../src/compaction/run.ts";
import { LlmError } from "../../src/llm/error.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { SUMMARY_HEADER } from "../../src/loop/compacted.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { redact } from "../../src/store/redact.ts";
import type { Llm, LlmRequest, ServerFrame } from "../../src/types.ts";
import { createChat, SUMMARY_MAX_TOKENS } from "./chat.ts";

const opus = "claude-opus-5-5";
const read = { name: "read", input: { path: "a.ts" } };

// A chat of two exchanges, and the flavour's run on its whole cut.
function flavourRun(llm: Llm, created: Record<string, unknown> = {}, instructions?: string): FlavourRun {
  const chat = createChat(created);
  chat.exchange("one");
  chat.exchange("two");
  const view = chat.view();
  const cut = wholeCut(view);
  if ("refused" in cut) throw new Error(cut.refused);
  const request = buildRequest(view, { maxTokens: SUMMARY_MAX_TOKENS, endAt: cut.through });
  return { thread: "t1", view, through: cut.through, request, instructions, llm, signal: new AbortController().signal };
}

// The fake, recording each request it streams.
function recordingFake(turns: FakeTurn[]): { llm: Llm; seen: LlmRequest[] } {
  const seen: LlmRequest[] = [];
  let next = 0;
  const llm = createFakeLlm((request) => {
    seen.push(request);
    return turns[next++]!;
  });
  return { llm, seen };
}

test("a chat on a model without on-demand compaction gets desk's summary: the request as sent, plus the prompt", async () => {
  const { llm, seen } = recordingFake([{ text: "<summary>Two questions.</summary>" }]);
  const run = flavourRun(llm, {}, "keep names");

  const written = await summaryFlavour.write(run);

  const lastTurn = seen[0]!.messages.at(-1)!;
  expect(seen[0]!.messages.slice(0, -1)).toEqual(run.request.messages.slice(0, -1));
  expect(lastTurn.content).toEqual([{ type: "text", text: "two" }, { type: "text", text: `${SUMMARY_PROMPT}\nFocus from the owner: keep names` }]);
  expect(written).toEqual({
    how: "desk",
    model: "fake",
    content: [{ type: "text", text: "<summary>Two questions.</summary>", citations: null }],
    stopReason: "end_turn",
    usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 },
  });
});

test("a tool call is never run: desk asks once more without tools, and both calls are counted", async () => {
  const { llm, seen } = recordingFake([{ text: "Let me look.", toolCalls: [read] }, { text: "<summary>S.</summary>" }]);

  const written = await summaryFlavour.write(flavourRun(llm, { tools: [{ name: "read", input_schema: { type: "object" } }] }));

  expect(seen.map((request) => request.tools.length)).toEqual([1, 0]);
  expect(written).toMatchObject({ how: "desk", usage: { input: 20, output: 8 } });
});

test("a second tool call, an empty reply or a cut-off reply is no summary", async () => {
  const twice = recordingFake([{ text: "a", toolCalls: [read] }, { text: "b", toolCalls: [read] }]);
  const empty = recordingFake([{ text: "" }, { text: "" }]);
  const cutOff = recordingFake([{ text: "<summary>Half", stopReason: "max_tokens" }]);

  expect(await summaryFlavour.write(flavourRun(twice.llm))).toEqual({ failed: "the model called a tool instead of writing a summary", usage: { input: 20, output: 2, cacheRead: 0, cacheWrite: 0 } });
  expect(await summaryFlavour.write(flavourRun(empty.llm))).toMatchObject({ failed: "the model wrote no summary" });
  expect(await summaryFlavour.write(flavourRun(cutOff.llm))).toMatchObject({ failed: "the summary was cut off" });
  expect(cutOff.seen).toHaveLength(1);
});

test("a Claude model that takes on-demand compaction gets the API's signed block, with desk's prompt as instructions", async () => {
  const fake = createFakeLlm([]);
  let instructions = "";
  const llm: Llm = {
    ...fake,
    compact(request, given, signal) {
      instructions = given;
      return fake.compact!(request, given, signal);
    },
  };

  const written = await summaryFlavour.write(flavourRun(llm, { model: opus }, "keep names"));

  expect(instructions).toBe(`${SUMMARY_PROMPT}\nFocus from the owner: keep names`);
  expect(written).toEqual({
    how: "anthropic",
    model: opus,
    content: [{ type: "compaction", content: "Summary (fake) of 3 messages.", signature: "fake-signature" }],
    stopReason: "compaction",
    usage: { input: 30, output: 20, cacheRead: 0, cacheWrite: 0 },
  } as never);
});

test("the API's answer with another stop reason is no summary, and its cost is kept", async () => {
  const usage = { input: 500, output: 16000, cacheRead: 0, cacheWrite: 0 };
  const llm: Llm = { ...createFakeLlm([]), compact: async () => ({ content: [], stopReason: "max_tokens", usage }) };
  const refusing: Llm = { ...llm, compact: async () => ({ content: [], stopReason: "tool_use", usage }) };

  expect(await summaryFlavour.write(flavourRun(llm, { model: opus }))).toEqual({ failed: "the summary was cut off", usage });
  expect(await summaryFlavour.write(flavourRun(refusing, { model: opus }))).toEqual({ failed: "the API wrote no summary (it stopped with tool_use)", usage });
});

test("a Claude chat on an Llm without compact, or on another provider, gets desk's summary", async () => {
  const { compact: _, ...noCompact } = createFakeLlm([{ text: "<summary>S.</summary>" }]);
  const openai = createFakeLlm([{ text: "<summary>S.</summary>" }]);

  expect(await summaryFlavour.write(flavourRun(noCompact, { model: opus }))).toMatchObject({ how: "desk" });
  expect(await summaryFlavour.write(flavourRun(openai, { model: opus, provider: "openai" }))).toMatchObject({ how: "desk", provider: "openai" });
});

test("the summary and observational memory are built in, and an unknown flavour falls back to the summary", () => {
  expect(builtinFlavours.map((flavour) => flavour.id)).toEqual(["summary", "observational"]);
  expect(findFlavour("observations")).toBe(summaryFlavour);
  expect(findFlavour(undefined)).toBe(summaryFlavour);
});

type Chat = ReturnType<typeof createChat>;

// The runner's deps on a chat, recording the frames it publishes.
function runner(chat: Chat, llm: Llm, flavours?: Flavour[]): { deps: RunDeps; frames: ServerFrame[] } {
  const frames: ServerFrame[] = [];
  const bus = { publish: (frame: ServerFrame) => frames.push(frame), subscribe: () => () => {} };
  const append: RunDeps["append"] = (...inputs) => {
    for (const input of inputs) chat.append(input.type, input.data, input.parent);
  };
  return { deps: { llm, bus, append, eventsOf: () => chat.view(), flavours, retryDelaysMs: [1, 1, 1] }, frames };
}

function contextEvents(chat: Chat) {
  return chat.view().filter((event) => event.type.startsWith("context."));
}

const signal = () => new AbortController().signal;

test("/compact on the fake stores desk's summary where the cut is, and the next request starts from it", async () => {
  const chat = createChat();
  chat.exchange("one", 400);
  const two = chat.exchange("two", 600);
  const { deps, frames } = runner(chat, createFakeLlm([{ text: "<summary>Asked two things.</summary>" }]));

  const result = await runCompaction(deps, { thread: "t1", by: "owner", instructions: "keep every file name", signal: signal() });

  expect(result).toEqual({ outcome: "compacted" });
  const [compacted] = contextEvents(chat);
  // 610 before; less the 600 summarised, plus the summary's 4 and the pinned 4.
  expect(compacted!.data).toMatchObject({ how: "desk", by: "owner", through: two.parent!, model: "fake", instructions: "keep every file name", tokens: { before: 610, after: 18 } });
  expect(compacted!.data).not.toHaveProperty("flavour");
  expect(frames).toEqual([
    { type: "compaction.live", thread: "t1", state: "running", before: 610 },
    { type: "compaction.live", thread: "t1", state: "ended", before: 610 },
  ]);
  const next = buildRequest(chat.view(), { maxTokens: 1000 }).messages;
  expect(next[0]).toEqual({ role: "user", content: [{ type: "text", text: `${SUMMARY_HEADER}\n\nAsked two things.` }] });
  expect(next.slice(1)).toEqual([{ role: "assistant", content: [{ type: "text", text: "answer to two", citations: null }] }]);
});

test("a Claude chat that takes on-demand compaction stores the API's block, sent back untouched", async () => {
  const chat = createChat({ model: opus });
  chat.exchange("one");
  chat.exchange("two");
  const { deps } = runner(chat, createFakeLlm([]));

  await runCompaction(deps, { thread: "t1", by: "owner", signal: signal() });

  const block = { type: "compaction", content: "Summary (fake) of 3 messages.", signature: "fake-signature" };
  expect(contextEvents(chat)[0]!.data).toMatchObject({ how: "anthropic", content: [block], stopReason: "compaction" });
  expect(buildRequest(chat.view(), { maxTokens: 1000 }).messages[0]).toEqual({ role: "assistant", content: [block] });
});

test("/compact N% records its share, keeps every item after the cut, and says when it condensed more", async () => {
  const chat = createChat();
  const replies = [1, 2, 3, 4, 5].map((n) => chat.exchange(`message ${n}`, n * 100));
  const { deps } = runner(chat, createFakeLlm(() => ({ text: "<summary>S.</summary>" })));

  expect(await runCompaction(deps, { thread: "t1", by: "owner", percent: 40, signal: signal() })).toEqual({ outcome: "compacted" });
  expect(contextEvents(chat)[0]!.data).toMatchObject({ through: replies[1]!.parent!, percent: 40 });
  const sent = buildRequest(chat.view(), { maxTokens: 1000 }).messages;
  expect(sent.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant", "user", "assistant"]);

  chat.exchange("six", 2000);
  chat.exchange("seven", 2100);
  // Six's request alone is 1,996 of 2,106 condensable tokens.
  expect(await runCompaction(deps, { thread: "t1", by: "owner", percent: 10, signal: signal() })).toEqual({ outcome: "compacted", share: 95 });
});

test("a refused cut writes nothing and shows nothing", async () => {
  const chat = createChat();
  chat.ask("one");
  const { deps, frames } = runner(chat, createFakeLlm([]));

  expect(await runCompaction(deps, { thread: "t1", by: "owner", signal: signal() })).toEqual({ refused: "Nothing to compact yet." });
  expect(contextEvents(chat)).toEqual([]);
  expect(frames).toEqual([]);
});

test("an agent chat is never compacted: the agent keeps its own history", async () => {
  const chat = createChat({ provider: "codex" });
  chat.exchange("one");
  const { deps, frames } = runner(chat, createFakeLlm([]));

  expect(await runCompaction(deps, { thread: "t1", by: "owner", signal: signal() })).toEqual({ refused: NOT_COMPACTED });
  expect(contextEvents(chat)).toEqual([]);
  expect(frames).toEqual([]);
});

test("Stop aborts the call and writes nothing", async () => {
  const chat = createChat();
  chat.exchange("one");
  const { deps, frames } = runner(chat, createFakeLlm([{ text: "<summary>A slow summary.</summary>", delayMs: 50 }]));
  const stop = new AbortController();

  const running = runCompaction(deps, { thread: "t1", by: "owner", signal: stop.signal });
  stop.abort();

  await expect(running).rejects.toThrow("aborted");
  expect(contextEvents(chat)).toEqual([]);
  expect(frames.at(-1)).toMatchObject({ state: "ended" });
});

test("passing trouble is retried; any other error is a failure in the adapter's words", async () => {
  const chat = createChat();
  chat.exchange("one");
  const fake = createFakeLlm([{ text: "<summary>S.</summary>" }]);
  let calls = 0;
  const flaky: Llm = {
    ...fake,
    stream(request, onEvent, abort) {
      calls++;
      if (calls === 1) throw new LlmError("overloaded", { status: 529, retryable: true });
      return fake.stream(request, onEvent, abort);
    },
  };
  const broken: Llm = { ...fake, stream: () => Promise.reject(new LlmError("This chat's provider, openai, isn't set up.", { retryable: false })) };

  expect(await runCompaction(runner(chat, flaky).deps, { thread: "t1", by: "owner", signal: signal() })).toEqual({ outcome: "compacted" });
  expect(calls).toBe(2);

  chat.exchange("two");
  expect(await runCompaction(runner(chat, broken).deps, { thread: "t1", by: "auto", executionId: "e2", signal: signal() })).toEqual({ outcome: "failed" });
  expect(contextEvents(chat).at(-1)!.data).toEqual({ by: "auto", executionId: "e2", model: "fake", reason: "This chat's provider, openai, isn't set up." });
});

test("no summary is a failure that keeps what the call cost", async () => {
  const chat = createChat();
  chat.exchange("one");
  const { deps } = runner(chat, createFakeLlm([{ text: "<summary>Half", stopReason: "max_tokens" }]));

  expect(await runCompaction(deps, { thread: "t1", by: "owner", signal: signal() })).toEqual({ outcome: "failed" });
  expect(contextEvents(chat).map((event) => event.data)).toEqual([{ by: "owner", model: "fake", reason: "the summary was cut off", usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 } }]);
});

// A flavour as a package would add it: it writes its own text, and the builder sends it unchanged.
const observations: Flavour = {
  id: "observations",
  label: "Observations",
  write: async () => ({ how: "desk", model: "fake", content: [{ type: "text", text: "Observed." }], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }),
};
const failing: Flavour = { id: "broken", label: "Broken", write: async () => ({ failed: "it broke" }) };

test("a registered flavour writes a compaction that the unchanged builder sends under the header", async () => {
  const chat = createChat();
  chat.exchange("one");
  const { deps } = runner(chat, createFakeLlm([]), [summaryFlavour, observations]);

  await runCompaction(deps, { thread: "t1", by: "owner", flavour: "observations", signal: signal() });

  expect(contextEvents(chat)[0]!.data).toMatchObject({ flavour: "observations" });
  expect(buildRequest(chat.view(), { maxTokens: 1000 }).messages[0]).toEqual({ role: "user", content: [{ type: "text", text: `${SUMMARY_HEADER}\n\nObserved.` }] });
});

test("a flavour that fails at the trigger falls back to the summary once; the owner's own run doesn't", async () => {
  const chat = createChat();
  chat.exchange("one");
  const owner = runner(chat, createFakeLlm([]), [summaryFlavour, failing]);

  expect(await runCompaction(owner.deps, { thread: "t1", by: "owner", flavour: "broken", signal: signal() })).toEqual({ outcome: "failed" });

  const auto = runner(chat, createFakeLlm([{ text: "<summary>S.</summary>" }]), [summaryFlavour, failing]);
  expect(await runCompaction(auto.deps, { thread: "t1", by: "auto", executionId: "e2", flavour: "broken", signal: signal() })).toEqual({ outcome: "compacted" });
  expect(contextEvents(chat).map((event) => event.type)).toEqual(["context.compaction_failed", "context.compaction_failed", "context.compacted"]);
  expect(contextEvents(chat).at(-1)!.data).not.toHaveProperty("flavour");
});

// The first call answers with a tool call (billed); every later call meets `trouble`.
function billedThenFailing(trouble: LlmError): { llm: Llm; calls: () => number } {
  const fake = createFakeLlm([{ text: "Let me look.", toolCalls: [read], usage: { input: 5000, output: 300, cacheRead: 0, cacheWrite: 0 } }]);
  let calls = 0;
  const llm: Llm = {
    ...fake,
    stream(request, onEvent, abort) {
      calls++;
      if (calls === 1) return fake.stream(request, onEvent, abort);
      return Promise.reject(trouble);
    },
  };
  return { llm, calls: () => calls };
}

test("when the try without tools fails, the first call's cost is kept and the billed attempt is never repeated", async () => {
  const tools = [{ name: "read", input_schema: { type: "object" } }];
  const billed = { input: 5000, output: 300, cacheRead: 0, cacheWrite: 0 };
  for (const trouble of [new LlmError("invalid request", { status: 400, retryable: false }), new LlmError("overloaded", { status: 529, retryable: true })]) {
    const chat = createChat({ tools });
    chat.exchange("one");
    const { llm, calls } = billedThenFailing(trouble);

    expect(await runCompaction(runner(chat, llm).deps, { thread: "t1", by: "owner", signal: signal() })).toEqual({ outcome: "failed" });
    expect(calls()).toBe(2);
    expect(contextEvents(chat).map((event) => event.data)).toEqual([{ by: "owner", model: "fake", reason: trouble.message, usage: billed }]);
  }
});

test("a redaction stored while the summary is written fails the compaction, so the summary of the old text is never sent", async () => {
  const secret = "sk-live-abc123";
  const chat = createChat();
  const first = chat.ask(`my key is ${secret}`);
  chat.reply(first, [{ type: "text", text: "noted", citations: null }]);
  chat.exchange("two");
  // The owner redacts the first message while the model writes; the summary keeps the key.
  const llm = createFakeLlm(() => {
    redact(chat.db, "node-a", createClock(), first, "secret");
    return { text: `<summary>The owner gave the key ${secret}.</summary>` };
  });

  expect(await runCompaction(runner(chat, llm).deps, { thread: "t1", by: "owner", signal: signal() })).toEqual({ outcome: "failed" });
  expect(contextEvents(chat).map((event) => event.data)).toEqual([
    { by: "owner", model: "fake", reason: "a message was redacted while the summary was written; compact again", usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 } },
  ]);
  expect(JSON.stringify(buildRequest(chat.view(), { maxTokens: 1000 }))).not.toContain(secret);
});
