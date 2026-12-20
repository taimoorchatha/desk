// The reflector (docs/spec/observational-memory.md, decision 7), on the fake
// model: scripted here, or playing the reflector itself (OMC).
import { expect, test } from "bun:test";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { startBackground } from "../../src/observe/background.ts";
import type { ObserveEventData } from "../../src/observe/events.ts";
import { logText, observationLog, renderLog } from "../../src/observe/log.ts";
import { CONDENSE_FURTHER } from "../../src/observe/prompt.ts";
import { reflect } from "../../src/observe/reflect.ts";
import { redact } from "../../src/store/redact.ts";
import type { AppendInput, Llm, LlmRequest, StoredEvent } from "../../src/types.ts";
import { createChat } from "../compaction/chat.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { input: 50, output: 20, cacheRead: 0, cacheWrite: 0 };
const SHORT = "Date: 2026-12-19\n- (12:00) [high] Tidied. (lasting, owner)\nCurrent task: go on.";

// A chat with three passes of 400 characters' notes each, about 120 tokens in all.
function setup(turns: FakeTurn[] = []) {
  const chat = createChat();
  const passes: StoredEvent[] = [];
  let from: string | null = null;
  for (let k = 1; k <= 3; k++) {
    const answer = chat.exchange(`q${k}`, 1000 * k);
    const line = `- (12:0${k}) [medium] Exchange ${k}: ${"x".repeat(360)}`;
    const data: ObserveEventData["om.observed"] = { from, through: answer.parent!, model: "fake", content: [{ type: "text", text: `Date: 2026-12-19\n${line}\nCurrent task: step ${k}.`, citations: null }], usage: ZERO, tokens: 1000 };
    passes.push(chat.append("om.observed", data));
    from = answer.parent!;
  }
  const requests: LlmRequest[] = [];
  let next = 0;
  const scripted = createFakeLlm(() => turns[next++]!);
  // Under its own prompt the fake reflects by itself; a test with turns plays the reflector instead.
  const llm: Llm = {
    listModels: scripted.listModels,
    stream(req, onEvent, signal) {
      requests.push(req);
      return scripted.stream(turns.length > 0 ? { ...req, system: "scripted reflector" } : req, onEvent, signal);
    },
  };
  const stored: AppendInput[] = [];
  const append = (...inputs: AppendInput[]) => {
    for (const input of inputs) {
      stored.push(input);
      chat.append(input.type, input.data);
    }
  };
  return { chat, passes, requests, stored, deps: { llm, append, eventsOf: () => chat.view(), retryDelaysMs: [] } };
}

test("nothing is due until the notes since the last reflection pass reflectAt", async () => {
  const { chat, requests, deps } = setup();

  expect(await reflect(deps, { thread: "t1", view: chat.view(), reflectAt: 1000 })).toBeUndefined();
  expect(requests).toHaveLength(0);
});

test("a reflection sends the reflector's prompt, no tools and max_tokens 16000, and names the newest pass", async () => {
  const { chat, passes, requests, stored, deps } = setup();
  const notes = logText(observationLog(chat.view()));

  await reflect(deps, { thread: "t1", view: chat.view(), reflectAt: 100 });

  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ tools: [], maxTokens: 16_000, model: "fake" });
  expect(requests[0]!.system.split("\n")[0]).toBe("desk reflector, version 1");
  expect(JSON.stringify(requests[0]!.messages)).toContain(JSON.stringify(notes).slice(1, -1));
  expect(stored.map((input) => input.type)).toEqual(["om.reflected"]);
  expect(stored[0]!.data).toMatchObject({ through: passes[2]!.id, model: "fake" });
  expect(stored[0]!.data).not.toHaveProperty("retried");
});

test("an answer over half of reflectAt is asked once more to condense further, and both calls are counted", async () => {
  const long = `Date: 2026-12-19\n- (12:00) [medium] ${"y".repeat(400)}\nCurrent task: go on.`;
  const { chat, requests, stored, deps } = setup([
    { text: long, usage },
    { text: SHORT, usage },
  ]);

  await reflect(deps, { thread: "t1", view: chat.view(), reflectAt: 100 });

  expect(requests).toHaveLength(2);
  expect((requests[1]!.messages[0]!.content as string).endsWith(CONDENSE_FURTHER)).toBe(true);
  expect(stored[0]!.data).toMatchObject({ retried: true, content: [{ type: "text", text: SHORT }], usage: { input: 100, output: 40 } });
});

test("still too long after the retry, the answer is kept anyway", async () => {
  const long = `Date: 2026-12-19\n- (12:00) [medium] ${"y".repeat(400)}\nCurrent task: go on.`;
  const { chat, stored, deps } = setup([
    { text: long, usage },
    { text: long, usage },
  ]);

  await reflect(deps, { thread: "t1", view: chat.view(), reflectAt: 100 });

  expect(stored.map((input) => input.type)).toEqual(["om.reflected"]);
  expect(stored[0]!.data).toMatchObject({ retried: true, content: [{ type: "text", text: long }] });
});

test("an answer with no dated line is a failure, stored with what it cost", async () => {
  const { chat, stored, deps } = setup([{ text: "No.", usage }]);

  expect(await reflect(deps, { thread: "t1", view: chat.view(), reflectAt: 100 })).toEqual({ failed: "the reflector wrote no dated line" });
  expect(stored).toEqual([{ thread: "t1", type: "om.failed", data: { what: "reflect", reason: "the reflector wrote no dated line", model: "fake", usage } }]);
});

test("a redaction while the reflector reads drops its notes", async () => {
  const { chat, stored, deps } = setup();
  const view = chat.view();
  const first = view.find((event) => event.type === "msg.user")!;
  redact(chat.db, "node-a", createClock(), first, "leaked password");

  expect(await reflect(deps, { thread: "t1", view, reflectAt: 100 })).toEqual({ failed: "a message was redacted while the reflector read the notes" });
  expect(stored.map((input) => input.type)).toEqual(["om.failed"]);
});

test("a reflection changes no request; the next condense point renders it, then the passes after it", async () => {
  const { chat, passes, deps } = setup();
  const before = JSON.stringify(buildRequest(chat.view(), { maxTokens: 1000 }));
  await reflect(deps, { thread: "t1", view: chat.view(), reflectAt: 100 });
  expect(JSON.stringify(buildRequest(chat.view(), { maxTokens: 1000 }))).toBe(before);

  const answer = chat.exchange("q4", 4000);
  const from = (passes[2]!.data as ObserveEventData["om.observed"]).through;
  const text = "Date: 2026-12-19\n- (12:04) [medium] Exchange 4.\nCurrent task: last.";
  chat.append("om.observed", { from, through: answer.parent!, model: "fake", content: [{ type: "text", text, citations: null }], usage: ZERO, tokens: 1000 });
  const rendered = renderLog(observationLog(chat.view()));
  expect(rendered).toContain("The fake reflector condensed");
  expect(rendered).not.toContain("Exchange 1:");
  expect(rendered.indexOf("The fake reflector")).toBeLessThan(rendered.indexOf("Exchange 4."));
});

test("the background tidies the notes after a pass that takes them past reflectAt", async () => {
  const chat = createChat();
  const bus = createBus();
  const append = (...inputs: AppendInput[]) => {
    for (const input of inputs) bus.publish({ type: "event", event: chat.append(input.type, input.data, input.parent) });
  };
  append({ thread: "t1", type: "compaction.chat_set", data: { flavour: "observational" } });
  const background = startBackground({ bus, llm: createFakeLlm([]), append, eventsOf: () => chat.view(), settings: () => ({ observational: { observeEvery: 2000, reflectAt: 10 } }), retryDelaysMs: [] });
  const answer = chat.exchange("one", 3000);
  bus.publish({ type: "event", event: answer });
  await background.idle();

  const types = chat.view().map((event) => event.type).filter((type) => type.startsWith("om."));
  expect(types).toEqual(["om.observed", "om.reflected"]);
});
