// The observer's call (docs/spec/observational-memory.md, decision 5), on
// the fake model with a scripted observer.
import { expect, test } from "bun:test";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import type { ObserveEventData } from "../../src/observe/events.ts";
import { observe, observerFailing, observerModel } from "../../src/observe/observe.ts";
import { createClock } from "../../src/node/clock.ts";
import { redact } from "../../src/store/redact.ts";
import type { AppendInput, Llm, LlmRequest, ModelInfo } from "../../src/types.ts";
import { createChat } from "../compaction/chat.ts";

const NOTES = "Date: 2026-12-19\n- (14:03) [high] The owner asked. (lasting, owner)\nCurrent task: answer.";
const usage = { input: 50, output: 20, cacheRead: 0, cacheWrite: 0 };

function setup(turn: (req: LlmRequest) => FakeTurn) {
  const chat = createChat();
  const requests: LlmRequest[] = [];
  // The fake answers the observer's prompt itself (OMC); under another
  // system prompt it plays this test's script instead.
  const scripted = createFakeLlm(turn);
  const llm: Llm = {
    listModels: scripted.listModels,
    stream(req, onEvent, signal) {
      requests.push(req);
      return scripted.stream({ ...req, system: "scripted observer" }, onEvent, signal);
    },
  };
  const stored: AppendInput[] = [];
  const append = (...inputs: AppendInput[]) => {
    for (const input of inputs) {
      stored.push(input);
      chat.append(input.type, input.data);
    }
  };
  return { chat, llm, requests, stored, deps: { llm, append, eventsOf: () => chat.view(), retryDelaysMs: [] } };
}

const model = (id: string, provider?: string): ModelInfo => ({ id, name: id, contextWindow: 200_000, efforts: ["low"], ...(provider ? { provider } : {}) });

test("the model: the owner's pick, else the cheapest priced on the chat's provider, else the chat's own", () => {
  const anthropic = createChat().view();
  const listed = [model("claude-sonnet-5-5"), model("claude-haiku-5-5"), model("fake")];

  expect(observerModel(anthropic, listed, { provider: "anthropic", model: "claude-sonnet-5-5" })).toMatchObject({ model: "claude-sonnet-5-5" });
  expect(observerModel(anthropic, listed)).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5" });
  expect(observerModel(anthropic, [model("fake")])).toMatchObject({ provider: "anthropic", model: "fake" });
  expect(observerModel(anthropic, undefined)).toMatchObject({ model: "fake" });
});

test("the model never crosses to another provider, however cheap", () => {
  const onOpenAi = createChat({ provider: "openai", model: "gpt-6-astra" }).view();
  const listed = [model("claude-haiku-5-5"), model("gpt-6-astra", "openai")];

  expect(observerModel(onOpenAi, listed)).toMatchObject({ provider: "openai", model: "gpt-6-astra" });
});

test("a pass sends the observer's prompt, no tools and max_tokens 4000, and stores the reply as returned", async () => {
  const { chat, requests, stored, deps } = setup(() => ({ text: NOTES, usage }));
  const answer = chat.exchange("Always run bun test.", 3000);

  const outcome = await observe(deps, { thread: "t1", view: chat.view(), from: null, through: answer.parent! });

  expect(outcome).toEqual({ passes: 1 });
  expect(requests[0]).toMatchObject({ tools: [], maxTokens: 4000, model: "fake" });
  expect(requests[0]!.system.split("\n")[0]).toBe("desk observer, version 1");
  expect(JSON.stringify(requests[0]!.messages)).toContain("Always run bun test.");
  const data = stored[0]!.data as ObserveEventData["om.observed"];
  expect(stored[0]!.type).toBe("om.observed");
  expect(data).toMatchObject({ from: null, through: answer.parent!, model: "fake", usage, tokens: 3000 });
  expect(data.content).toEqual([{ type: "text", text: NOTES, citations: null }]);
});

test("a reply with no dated line is a failure, stored with what it cost", async () => {
  const { chat, stored, deps } = setup(() => ({ text: "I can't help with that.", usage }));
  const answer = chat.exchange("one");

  const outcome = await observe(deps, { thread: "t1", view: chat.view(), from: null, through: answer.parent! });

  expect(outcome).toEqual({ failed: "the observer wrote no dated line" });
  expect(stored).toEqual([{ thread: "t1", type: "om.failed", data: { what: "observe", reason: "the observer wrote no dated line", model: "fake", usage } }]);
});

test("an observer that takes too long is a failure", async () => {
  const { chat, stored, deps } = setup(() => ({ text: NOTES, delayMs: 200 }));
  const answer = chat.exchange("one");

  const outcome = await observe({ ...deps, observeMs: 20 }, { thread: "t1", view: chat.view(), from: null, through: answer.parent! });

  expect(outcome).toEqual({ failed: "timed out" });
  expect(stored[0]).toMatchObject({ type: "om.failed", data: { what: "observe", reason: "timed out" } });
});

test("a range too long for one call is observed in passes, each from the last one's end", async () => {
  const { chat, requests, stored, deps } = setup(() => ({ text: NOTES, usage }));
  const ends = ["a", "b", "c"].map((letter) => chat.exchange(letter.repeat(120_000)).parent!);

  const outcome = await observe(deps, { thread: "t1", view: chat.view(), from: null, through: ends[2]! });

  expect(outcome).toEqual({ passes: 3 });
  const passes = stored.map((input) => input.data as ObserveEventData["om.observed"]);
  expect(passes.map((pass) => [pass.from, pass.through])).toEqual([[null, ends[0]!], [ends[0]!, ends[1]!], [ends[1]!, ends[2]!]]);
  // The later passes read the notes so far.
  expect(JSON.stringify(requests[2]!.messages)).toContain("The owner asked.");
});

// The redact route allows a redaction while a pass is out; its notes may
// quote the redacted words, so they never reach the log.
test("a message redacted while the observer reads it fails the pass, with what it cost", async () => {
  const { chat, requests, stored, deps } = setup(() => ({ text: NOTES, usage, delayMs: 100 }));
  const secret = chat.ask("Log in to staging with the password hunter2-staging.");

  const pass = observe(deps, { thread: "t1", view: chat.view(), from: null, through: secret.id });
  while (requests.length === 0) await Bun.sleep(1);
  redact(chat.db, "node-a", createClock(), secret, "leaked password");

  const reason = "a message was redacted while the observer read it";
  expect(await pass).toEqual({ failed: reason });
  expect(stored).toEqual([{ thread: "t1", type: "om.failed", data: { what: "observe", reason, model: "fake", usage } }]);
  expect(chat.view().some((event) => event.type === "om.observed")).toBe(false);
});

test("three failed passes in a row pause the observer until a pass or a condense point", () => {
  const chat = createChat();
  const failed = (reason: string) => chat.append("om.failed", { what: "observe", reason });
  failed("one");
  failed("two");
  expect(observerFailing(chat.view())).toBeUndefined();
  failed("three");
  expect(observerFailing(chat.view())).toBe("three");
  chat.append("om.observed", { from: null, through: "x", model: "fake", content: [], usage, tokens: 0 });
  expect(observerFailing(chat.view())).toBeUndefined();
});
