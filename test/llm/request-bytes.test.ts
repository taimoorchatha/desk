// Invariant 3 across the reader change: this recorded Anthropic thread built
// to exactly these bytes before provider support went in. If the hash moves,
// an Anthropic chat's request changed, which breaks its prompt cache.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const thinking: Anthropic.ContentBlock = { type: "thinking", thinking: "Plan the read.", signature: "sig==" };
const redactedThinking: Anthropic.ContentBlock = { type: "redacted_thinking", data: "opaque" };
const answer: Anthropic.ContentBlock = { type: "text", text: "Done.", citations: null };
const readCall: Anthropic.ContentBlock = { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.txt" }, caller: { type: "direct" } };
const runCall: Anthropic.ContentBlock = { type: "tool_use", id: "toolu_2", name: "run_command", input: { command: "ls" }, caller: { type: "direct" } };

function recordedThread() {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const append = (type: string, data: unknown, parent?: string) => appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
  const reply = (executionId: string, content: Anthropic.ContentBlock[], parent: string, stopReason: string) =>
    append("msg.assistant", { executionId, model: "claude-opus-5-5", content, stopReason, usage }, parent);

  append("thread.created", { title: "T", model: "claude-opus-5-5", effort: "high", system: "Be brief." });
  const first = append("msg.user", { text: "Read a.txt and list the folder", clientId: "c1" });
  append("execution.started", { executionId: "e1" });
  const step1 = reply("e1", [thinking, readCall, runCall], first.id, "tool_use");
  const started = append("tool.started", { executionId: "e1", callId: "toolu_1", name: "read_file", input: { path: "a.txt" }, title: "a.txt", kind: "read" });
  append("tool.ended", { executionId: "e1", callId: "toolu_1", status: "completed", output: "hello", ms: 1 });
  append("tool.ended", { executionId: "e1", callId: "toolu_2", status: "error", output: "denied", ms: 1 });
  append("msg.system", { text: "A note." });
  append("thread.effort_changed", { effort: "low" });
  append("msg.user", { text: "Also say hi", clientId: "c2" });
  reply("e1", [redactedThinking, answer], step1.id, "end_turn");
  append("execution.ended", { executionId: "e1", outcome: "done" });
  append("event.redacted", { target: started.id, reason: "leak" });
  const second = append("msg.user", { text: "Thanks", clientId: "c3" });
  append("execution.started", { executionId: "e2" });
  reply("e2", [thinking, answer], second.id, "end_turn");
  append("execution.ended", { executionId: "e2", outcome: "done" });
  append("msg.user", { text: "One more", clientId: "c4" });
  return threadEvents(db, "t1");
}

test("a recorded Anthropic thread builds the same request bytes as before", () => {
  const bytes = JSON.stringify(buildRequest(recordedThread(), { maxTokens: 64000 }));
  const hash = createHash("sha256").update(bytes).digest("hex");

  expect(hash).toBe("a872238e4ec62c4514b82609c6ba2fcd52d6c9b8889c553324febabe6f5afd49");
});
