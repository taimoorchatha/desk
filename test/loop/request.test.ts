import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type Anthropic from "@anthropic-ai/sdk";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";

const clock = createClock();
const opts = { maxTokens: 64000 };
let db: Database;

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  const data = { title: "T", model: "claude-opus-5-5", effort: "high", system: "Be brief." };
  append("thread.created", data);
});

function append(type: string, data: unknown, parent?: string) {
  return appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

function reply(executionId: string, content: Anthropic.ContentBlock[], parent: string) {
  const data = { executionId, model: "m", content, stopReason: "end_turn", usage };
  return append("msg.assistant", data, parent);
}

function exchange(question: string, content: Anthropic.ContentBlock[]) {
  const user = append("msg.user", { text: question, clientId: question });
  append("execution.started", { executionId: question });
  reply(question, content, user.id);
  append("execution.ended", { executionId: question, outcome: "done" });
}

function messages() {
  return buildRequest(threadEvents(db, "t1"), opts).messages;
}

function userText(text: string): Anthropic.TextBlockParam {
  return { type: "text", text };
}

const thinking: Anthropic.ContentBlock = { type: "thinking", thinking: "Hmm.", signature: "sig==" };
const answer: Anthropic.ContentBlock = { type: "text", text: "Hello.", citations: null };

test("takes model, effort and system from thread.created", () => {
  const request = buildRequest(threadEvents(db, "t1"), opts);

  expect(request).toEqual({
    model: "claude-opus-5-5",
    effort: "high",
    system: "Be brief.",
    messages: [],
    tools: [],
    maxTokens: 64000,
  });
});

test("user text becomes one text block and assistant content passes through unchanged", () => {
  exchange("Hi", [thinking, answer]);
  append("thread.renamed", { title: "Greetings" });
  append("something.new", { extra: true });

  const request = buildRequest(threadEvents(db, "t1"), opts);

  expect(request.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "Hi" }] },
    { role: "assistant", content: [thinking, answer] },
  ]);
});

test("request N's messages, except a last user turn that may grow, are a byte prefix of N+1's", () => {
  exchange("Hi", [thinking, answer]);
  const second = append("msg.user", { text: "And again?", clientId: "c2" });
  const before = messages();

  append("execution.started", { executionId: "e2" });
  reply("e2", [answer], second.id);
  append("execution.ended", { executionId: "e2", outcome: "done" });
  exchange("Third", [answer]);
  const after = JSON.stringify(messages());

  const settled = JSON.stringify(before.slice(0, -1)).slice(0, -1);
  expect(after.startsWith(settled)).toBe(true);
  expect(JSON.stringify(messages().slice(0, before.length))).toBe(JSON.stringify(before));
});

test("a reply sits right after the message it answered, not after one stored mid-reply", () => {
  const first = append("msg.user", { text: "u1", clientId: "u1" });
  append("msg.user", { text: "u2", clientId: "u2" });
  reply("e1", [answer], first.id);

  expect(messages()).toEqual([
    { role: "user", content: [userText("u1")] },
    { role: "assistant", content: [answer] },
    { role: "user", content: [userText("u2")] },
  ]);
});

test("user messages with no reply between them merge into one turn", () => {
  append("msg.user", { text: "u1", clientId: "u1" });
  append("execution.started", { executionId: "e1" });
  append("execution.ended", { executionId: "e1", outcome: "failed", error: "overloaded" });
  append("msg.user", { text: "u2", clientId: "u2" });

  expect(messages()).toEqual([{ role: "user", content: [userText("u1"), userText("u2")] }]);
});

test("an assistant message with empty content is skipped", () => {
  const first = append("msg.user", { text: "u1", clientId: "u1" });
  reply("e1", [], first.id);
  append("msg.user", { text: "u2", clientId: "u2" });

  expect(messages()).toEqual([{ role: "user", content: [userText("u1"), userText("u2")] }]);
});

test("is deterministic: the same events give the same bytes", () => {
  exchange("Hi", [thinking, answer]);
  const first = JSON.stringify(buildRequest(threadEvents(db, "t1"), opts));
  const second = JSON.stringify(buildRequest(threadEvents(db, "t1"), opts));

  expect(second).toBe(first);
});

test("a thread without thread.created is an error", () => {
  expect(() => buildRequest([], opts)).toThrow("thread.created");
});
