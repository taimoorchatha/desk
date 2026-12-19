// The builder starting from a compaction (docs/spec/compaction.md, decision 4).
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { toResponsesBody } from "../../src/llm/openai/request.ts";
import { SUMMARY_HEADER } from "../../src/loop/compacted.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { CompactionHow, LlmRequest, ReplyContent, StoredEvent } from "../../src/types.ts";

const clock = createClock();
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const thinking = { type: "thinking", thinking: "Plan.", signature: "sig==" };
const block = { type: "compaction", content: "Summary of the start.", signature: "sig" };
const opus = "claude-opus-5-5";
let db: Database;

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function append(type: string, data: unknown, parent?: string): StoredEvent {
  return appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
}

function start(extra: Record<string, unknown> = {}) {
  append("thread.created", { title: "T", model: opus, effort: "high", system: "Be brief.", ...extra });
}

function ask(text: string): StoredEvent {
  return append("msg.user", { text, clientId: text });
}

function reply(parent: StoredEvent, content: ReplyContent, model = opus): StoredEvent {
  return append("msg.assistant", { executionId: "e1", model, content, stopReason: "end_turn", usage }, parent.id);
}

const answer = (text: string): ReplyContent => [thinking, { type: "text", text: `answer to ${text}` }];

// A question and its reply; returns the question, where a compaction cuts.
function exchange(text: string, model = opus): StoredEvent {
  const question = ask(text);
  reply(question, answer(text), model);
  return question;
}

function compact(through: StoredEvent, how: CompactionHow = "anthropic", content: ReplyContent = [block]): StoredEvent {
  const tokens = { before: 1000, after: 100 };
  return append("context.compacted", { how, by: "owner", through: through.id, model: opus, content, stopReason: "compaction", usage, tokens });
}

function build(endAt?: string): LlmRequest {
  return buildRequest(threadEvents(db, "t1"), { maxTokens: 64000, endAt });
}

function expectPrefix(before: LlmRequest["messages"], after: LlmRequest["messages"]) {
  expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before));
}

test("an Anthropic compaction sends its block untouched as a turn of its own, then the kept items as stored", () => {
  start();
  exchange("one");
  const two = exchange("two");
  compact(two);
  ask("three");

  expect(build()).toEqual({
    model: opus,
    effort: "high",
    system: "Be brief.",
    messages: [
      { role: "assistant", content: [block] },
      { role: "assistant", content: answer("two") },
      { role: "user", content: [{ type: "text", text: "three" }] },
    ],
    tools: [],
    maxTokens: 64000,
  } as LlmRequest);
});

test("desk's summary goes as user text under the header, and kept replies lose their thinking", () => {
  start();
  exchange("one");
  const two = exchange("two");
  compact(two, "desk", [{ type: "text", text: "<summary>Short.</summary>" }]);
  exchange("three");
  ask("four");

  expect(build().messages).toEqual([
    { role: "user", content: [{ type: "text", text: `${SUMMARY_HEADER}\n\nShort.` }] },
    { role: "assistant", content: [{ type: "text", text: "answer to two" }] },
    { role: "user", content: [{ type: "text", text: "three" }] },
    { role: "assistant", content: answer("three") },
    { role: "user", content: [{ type: "text", text: "four" }] },
  ] as LlmRequest["messages"]);
});

test("a block on a model without on-demand compaction goes as text", () => {
  start();
  const one = exchange("one");
  compact(one);
  append("thread.model_changed", { model: "claude-sonnet-4-5" });
  ask("two");

  const [first, kept] = build().messages;

  expect(first).toEqual({ role: "user", content: [{ type: "text", text: `${SUMMARY_HEADER}\n\nSummary of the start.` }] });
  expect(kept).toEqual({ role: "assistant", content: [{ type: "text", text: "answer to one" }] });
});

test("a kept reply from another model than the summary's loses its thinking", () => {
  start();
  const one = exchange("one", "claude-sonnet-5-5");
  compact(one);
  ask("two");

  expect(build().messages[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "answer to one" }] });
});

test("the first request after a compaction is its turn and the kept items, and each later one extends it", () => {
  start();
  exchange("one");
  const two = exchange("two");
  const beforeCompaction = build().messages;
  compact(two);
  const three = ask("three");
  let before = build().messages;

  expect(before).toHaveLength(3);
  expect(before[0]).toEqual({ role: "assistant", content: [block] });
  expect(beforeCompaction).toHaveLength(4);

  for (const step of [() => reply(three, answer("three")), () => append("msg.system", { text: "A note." }), () => ask("four")]) {
    step();
    const after = build().messages;
    expectPrefix(before, after);
    before = after;
  }
});

test("a note due with a summarised message isn't sent again, and a waiting note is", () => {
  start();
  exchange("one");
  append("msg.system", { text: "Summarised note." });
  const two = exchange("two");
  append("msg.system", { text: "Waiting note." });
  compact(two);
  ask("three");

  expect(build().messages.at(-1)).toEqual({
    role: "user",
    content: [
      { type: "text", text: "three" },
      { type: "text", text: "Waiting note." },
    ],
  });
  expect(JSON.stringify(build())).not.toContain("Summarised note.");
});

const readCall = (id: string) => ({ type: "tool_use", id, name: "read_file", input: { path: "a.txt" }, caller: { type: "direct" } });

function result(callId: string): StoredEvent {
  return append("tool.ended", { executionId: "e1", callId, status: "completed", output: `read ${callId}`, ms: 1 });
}

async function fakeAccepts(req: LlmRequest) {
  await createFakeLlm([{ text: "ok" }]).stream(req, () => {}, new AbortController().signal);
}

const low = { role: "system", content: [], output_config: { effort: "low" } } as LlmRequest["messages"][number];

test("the effort a compaction hid is restated once, after the first owner message after the old replies", async () => {
  start();
  exchange("one");
  append("thread.effort_changed", { effort: "low" });
  const two = ask("two");
  reply(two, [readCall("toolu_1")]);
  const firstResult = result("toolu_1");
  compact(two);
  // Compacted between two steps: tool results aren't new input, so no effort
  // message goes among them.
  reply(firstResult, [readCall("toolu_2"), readCall("toolu_3")]);
  result("toolu_2");
  const lastResult = result("toolu_3");
  expect(build().messages.filter((message) => message.role === "system")).toHaveLength(0);

  reply(lastResult, [{ type: "text", text: "Read both." }]);
  const three = ask("three");
  const restated = build().messages;
  expect(restated.slice(-2)).toEqual([{ role: "user", content: [{ type: "text", text: "three" }] }, low]);
  await fakeAccepts(build());

  reply(three, answer("three"));
  ask("four");
  const later = build().messages;
  expectPrefix(restated, later);
  expect(later.filter((message) => message.role === "system")).toHaveLength(1);
  expect(build(three.id).messages).toEqual(restated);
});

test("the message that triggered the compaction gets the hidden effort, and endAt rebuilds that request", () => {
  start();
  append("thread.effort_changed", { effort: "low" });
  const one = exchange("one");
  const two = ask("two");
  compact(one);
  const sent = build();
  expect(sent.messages.slice(-2)).toEqual([{ role: "user", content: [{ type: "text", text: "two" }] }, low]);

  reply(two, answer("two"));
  expect(JSON.stringify(build(two.id))).toBe(JSON.stringify(sent));
});

test("an effort change placed after the cut stays where it was sent, kept turns and all", () => {
  start();
  exchange("one");
  const two = exchange("two");
  append("thread.effort_changed", { effort: "low" });
  exchange("three");
  const keptAsSent = build().messages.slice(3);
  compact(two);
  expect(build().messages.slice(1)).toEqual(keptAsSent);
});

test("a newer compaction keeps an older one's restated effort among its kept turns", () => {
  start();
  append("thread.effort_changed", { effort: "low" });
  const one = exchange("one");
  const two = exchange("two");
  compact(one);
  exchange("three");
  const sent = build().messages;
  expect(sent.at(-2)).toEqual(low);

  compact(two);
  expect(build().messages.slice(1)).toEqual(sent.slice(3));
});

test("an effort picked right before the message that triggers a compaction reaches its reply", () => {
  start();
  const one = exchange("one");
  append("thread.effort_changed", { effort: "low" });
  ask("two");
  compact(one);

  expect(build().messages.slice(2)).toEqual([low, { role: "user", content: [{ type: "text", text: "two" }] }]);
});

test("an effort change after the compaction is placed as before, and the hidden effort isn't restated", () => {
  start();
  append("thread.effort_changed", { effort: "low" });
  const one = exchange("one");
  compact(one);
  append("thread.effort_changed", { effort: "medium" });
  ask("two");

  expect(build().messages.slice(2)).toEqual([
    { role: "system", content: [], output_config: { effort: "medium" } },
    { role: "user", content: [{ type: "text", text: "two" }] },
  ] as LlmRequest["messages"]);
});

test("after Undo the request is the one the events give without that compaction", () => {
  start();
  exchange("one");
  const two = exchange("two");
  const compaction = compact(two);
  append("context.compaction_undone", { compaction: compaction.id });
  ask("three");

  const events = threadEvents(db, "t1");
  const withoutCompaction = events.filter((event) => !event.type.startsWith("context."));
  const expected = buildRequest(withoutCompaction, { maxTokens: 64000 });

  expect(JSON.stringify(buildRequest(events, { maxTokens: 64000 }))).toBe(JSON.stringify(expected));
  expect(expected.messages).toHaveLength(5);
});

const ownPlan = (text: string): ReplyContent => [{ type: "thinking", thinking: `Plan for ${text}.`, signature: `sig-${text}` }, { type: "text", text: `answer to ${text}` }];

for (const withdraw of ["undo", "redaction"]) {
  test(`after a compaction's ${withdraw}, only replies written under it lose their thinking`, () => {
    start();
    const one = ask("one");
    reply(one, ownPlan("one"));
    const compaction = compact(one);
    const two = ask("two");
    reply(two, ownPlan("two"));
    if (withdraw === "undo") append("context.compaction_undone", { compaction: compaction.id });
    else append("event.redacted", { target: compaction.id, reason: "owner" });
    const three = ask("three");
    reply(three, ownPlan("three"));
    ask("four");

    const sent = JSON.stringify(build());
    expect(sent).toContain("Plan for one.");
    expect(sent).not.toContain("Plan for two.");
    expect(sent).toContain("Plan for three.");
  });
}

test("a reply kept through desk's summary and then an API block doesn't get its thinking back", () => {
  start();
  exchange("one");
  const two = exchange("two");
  const three = ask("three");
  reply(three, ownPlan("three"));
  compact(two, "desk", [{ type: "text", text: "<summary>Short.</summary>" }]);
  expect(JSON.stringify(build())).not.toContain("Plan for three.");

  compact(three);
  ask("four");
  expect(JSON.stringify(build())).not.toContain("Plan for three.");
});

test("endAt rebuilds exactly a request already sent, with no later effort change", () => {
  start();
  const one = exchange("one");
  compact(one);
  const two = ask("two");
  reply(two, [readCall("toolu_1"), readCall("toolu_2")]);
  result("toolu_1");
  const last = result("toolu_2");
  const sent = JSON.stringify(build());
  exchange("three");
  append("thread.effort_changed", { effort: "low" });
  ask("four");

  expect(JSON.stringify(build(last.id))).toBe(sent);
  expect(JSON.stringify(build())).not.toBe(sent);
});

test("a Responses chat sends desk's summary as one user message item", () => {
  start({ model: "gpt-6-astra", provider: "openai" });
  const one = ask("one");
  reply(one, [{ type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Hi.", annotations: [] }] }], "gpt-6-astra");
  compact(one, "desk", [{ type: "text", text: "<summary>Short.</summary>" }]);
  ask("two");

  const profile = { systemRole: "developer" as const, sendsStore: true, sendsInclude: true };
  const { body } = toResponsesBody(build(), profile, { efforts: ["high"], maxOutput: 8000 });
  const input = body.input as unknown[];

  expect(input[1]).toEqual({ type: "message", role: "user", content: [{ type: "input_text", text: `${SUMMARY_HEADER}\n\nShort.` }] });
  expect(input).toHaveLength(4);
});
