// Writing a compaction: the summary flavour (docs/spec/compaction.md, decisions 5 and 18).
import { expect, test } from "bun:test";
import { wholeCut } from "../../src/compaction/cut.ts";
import { builtinFlavours, findFlavour, type FlavourRun, summaryFlavour } from "../../src/compaction/flavours.ts";
import { SUMMARY_PROMPT } from "../../src/compaction/prompt.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { buildRequest } from "../../src/loop/request.ts";
import type { Llm, LlmRequest } from "../../src/types.ts";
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

test("the summary is the one built-in flavour, and an unknown one falls back to it", () => {
  expect(builtinFlavours.map((flavour) => flavour.id)).toEqual(["summary"]);
  expect(findFlavour("observations")).toBe(summaryFlavour);
  expect(findFlavour(undefined)).toBe(summaryFlavour);
});
