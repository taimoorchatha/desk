// A chat written straight into an in-memory log, for the compaction tests.
// Each reply records the request the builder gave just before it, so a test
// can check that a cut rebuilds exactly a request the chat already sent.
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { LlmRequest, ReplyContent, StoredEvent } from "../../src/types.ts";

export const SUMMARY_MAX_TOKENS = 16_000;

export function createChat(created: Record<string, unknown> = {}) {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const sent = new Map<string, LlmRequest>();

  function append(type: string, data: unknown, parent?: string): StoredEvent {
    return appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
  }
  append("thread.created", { title: "T", model: "fake", effort: "high", system: "Be brief.", ...created });

  function view(): StoredEvent[] {
    return threadEvents(db, "t1");
  }

  function ask(text: string): StoredEvent {
    return append("msg.user", { text, clientId: text });
  }

  // input: the request's size as the model reported it.
  function reply(parent: StoredEvent, content: ReplyContent, input = 100, output = 10): StoredEvent {
    const request = buildRequest(view(), { maxTokens: SUMMARY_MAX_TOKENS });
    const stopReason = content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
    const usage = { input, output, cacheRead: 0, cacheWrite: 0 };
    const event = append("msg.assistant", { executionId: "e1", model: "fake", content, stopReason, usage }, parent.id);
    sent.set(event.id, request);
    return event;
  }

  // A question and its answer; returns the answer.
  function exchange(text: string, input = 100): StoredEvent {
    return reply(ask(text), [{ type: "text", text: `answer to ${text}`, citations: null }], input);
  }

  // One step of a tool loop: a reply that calls a tool, then its result.
  // Returns the result, the next reply's parent.
  function toolStep(parent: StoredEvent, callId: string, output: string, input = 100): StoredEvent {
    reply(parent, [{ type: "tool_use", id: callId, name: "read", input: {}, caller: { type: "direct" } }], input);
    return append("tool.ended", { executionId: "e1", callId, status: "completed", output, ms: 1 });
  }

  return { db, append, view, ask, reply, exchange, toolStep, sent };
}
