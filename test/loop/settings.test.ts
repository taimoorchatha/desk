// Changing a thread's effort or model mid-thread, as the request builder sends it.
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type Anthropic from "@anthropic-ai/sdk";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { buildRequest, threadSettings } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { LlmRequest } from "../../src/types.ts";

const clock = createClock();
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const thinking: Anthropic.ContentBlock = { type: "thinking", thinking: "Hmm.", signature: "sig==" };
const answer: Anthropic.ContentBlock = { type: "text", text: "Hello.", citations: null };
let db: Database;

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function append(type: string, data: unknown, parent?: string) {
  return appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
}

function exchange(question: string) {
  const user = append("msg.user", { text: question, clientId: question });
  append("execution.started", { executionId: question });
  append("msg.assistant", { executionId: question, model: "m", content: [thinking, answer], stopReason: "end_turn", usage }, user.id);
  append("execution.ended", { executionId: question, outcome: "done" });
}

const request = () => buildRequest(threadEvents(db, "t1"), { maxTokens: 100 });
const fakeAccepts = (req: LlmRequest) => createFakeLlm([{ text: "ok" }]).stream(req, () => {}, new AbortController().signal);

function thread(model: string) {
  append("thread.created", { title: "T", model, effort: "medium", system: "s" });
  exchange("Hi");
}

test("an effort change is an effort message before the next user turn, and the top-level effort holds", async () => {
  thread("claude-opus-5-5");
  append("msg.user", { text: "again", clientId: "2" });
  const before = request();
  // The same exchange, with the effort changed while the thread was idle.
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  thread("claude-opus-5-5");
  append("thread.effort_changed", { effort: "high" });
  append("msg.user", { text: "again", clientId: "2" });
  const after = request();

  expect(after.effort).toBe("medium");
  expect(after.messages.slice(0, 2)).toEqual(before.messages.slice(0, 2));
  expect(after.messages.slice(2)).toEqual([
    { role: "system", content: [], output_config: { effort: "high" } },
    before.messages[2]!,
  ]);
  await fakeAccepts(after);
});

test("each request after an effort change extends the last one", () => {
  thread("claude-opus-5-5");
  append("thread.effort_changed", { effort: "low" });
  exchange("next");
  const first = request();
  append("msg.user", { text: "more", clientId: "3" });

  expect(request().messages.slice(0, first.messages.length)).toEqual(first.messages);
});

test("a model without effort messages gets the newest effort at the top instead", () => {
  thread("claude-opus-4-8");
  append("thread.effort_changed", { effort: "xhigh" });
  append("msg.user", { text: "again", clientId: "2" });

  const sent = request();

  expect(sent.effort).toBe("xhigh");
  expect(sent.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
});

test("a model change sends the new model and passes earlier thinking back unchanged", () => {
  thread("claude-opus-5-5");
  append("thread.model_changed", { model: "claude-sonnet-5-5" });
  append("msg.user", { text: "again", clientId: "2" });

  const sent = request();

  expect(sent.model).toBe("claude-sonnet-5-5");
  expect(sent.system).toBe("s");
  expect(sent.messages[1]).toEqual({ role: "assistant", content: [thinking, answer] });
});

test("the thread's settings are the newest of each", () => {
  thread("claude-opus-5-5");
  append("thread.effort_changed", { effort: "low" });
  append("thread.model_changed", { model: "claude-haiku-5-5" });
  append("thread.effort_changed", { effort: "max" });

  expect(threadSettings(threadEvents(db, "t1"))).toEqual({ model: "claude-haiku-5-5", effort: "max" });
});
