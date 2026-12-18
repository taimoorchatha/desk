import { expect, test } from "bun:test";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import type { ReplyContent } from "../../src/types.ts";

const SECRET = "sk-test-123";
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc==" };
const message = (text: string) => ({ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}' };

function chat() {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const append = (type: string, data: unknown, parent?: string) => appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
  const reply = (content: ReplyContent, parent: string) => append("msg.assistant", { executionId: "e1", provider: "openai", model: "gpt", content, stopReason: "tool_use", usage }, parent);
  append("thread.created", { title: "T", model: "gpt", effort: "high", system: "Be brief." });
  return { db, clock, append, reply };
}

test("the builder sends a Responses reply's items as stored and puts the call's result after it", () => {
  const { db, append, reply } = chat();
  const user = append("msg.user", { text: "Read it", clientId: "c1" });
  const step = reply([reasoning, call, message("Reading.")], user.id);
  append("tool.ended", { executionId: "e1", callId: "call_1", status: "completed", output: "hello", ms: 1 });
  reply([message("Done.")], step.id);

  const { messages } = buildRequest(threadEvents(db, "t1"), { maxTokens: 1000 });

  expect(messages.map((turn) => turn.role)).toEqual(["user", "assistant", "user", "assistant"]);
  expect(messages[1]).toEqual({ role: "assistant", content: [reasoning, call, message("Reading.")] });
  expect(messages[2]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "hello" }] });
});

test("after a redaction, a Responses reply stored before it is sent without its reasoning", () => {
  const { db, clock, append, reply } = chat();
  const secret = append("msg.user", { text: `key ${SECRET}`, clientId: "c1" });
  reply([reasoning, message(`Got ${SECRET}`)], secret.id);
  redact(db, "node-a", clock, secret, "leak");

  const { messages } = buildRequest(threadEvents(db, "t1"), { maxTokens: 1000 });

  expect(messages[1]).toEqual({ role: "assistant", content: [message(`Got ${SECRET}`)] });
});

test("redacting a Responses reply blanks its text and arguments and drops its reasoning", () => {
  const { db, clock, append, reply } = chat();
  const user = append("msg.user", { text: "go", clientId: "c1" });
  const step = reply([reasoning, call, message(`Using ${SECRET}`)], user.id);
  redact(db, "node-a", clock, step, "leak");

  const stored = threadEvents(db, "t1").find((event) => event.id === step.id)!.data as { content: ReplyContent };

  expect(stored.content).toEqual([{ ...call, arguments: "{}" }, message("[redacted]")]);
  expect(JSON.stringify(stored)).not.toContain(SECRET);
});
