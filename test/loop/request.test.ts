import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type Anthropic from "@anthropic-ai/sdk";
import { buildRequest, conversationOrder } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { StoredEvent } from "../../src/types.ts";

const clock = createClock();
const opts = { maxTokens: 64000 };
let db: Database;
let origin: string;

function freshThread() {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  origin = "node-a";
  const data = { title: "T", model: "claude-opus-5-5", effort: "high", system: "Be brief." };
  append("thread.created", data);
}

beforeEach(freshThread);

function append(type: string, data: unknown, parent?: string) {
  return appendEvent(db, origin, clock, { thread: "t1", type, data, parent });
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

function toolUse(id: string): Anthropic.ContentBlock {
  return { type: "tool_use", id, name: "read_file", input: { path: id }, caller: { type: "direct" } };
}

function toolEnded(callId: string, output: string, status = "completed") {
  return append("tool.ended", { executionId: "e1", callId, status, output, ms: 1 });
}

function toolResult(id: string, content: string): Anthropic.ToolResultBlockParam {
  return { type: "tool_result", tool_use_id: id, content };
}

// The next reply's parent here is not the last result, to show it can't split them.
test("tool results follow their reply in tool_use order; failed ones are errors", () => {
  const user = append("msg.user", { text: "u1", clientId: "u1" });
  append("execution.started", { executionId: "e1" });
  reply("e1", [answer, toolUse("a"), toolUse("b")], user.id);
  toolEnded("b", "B failed", "error");
  const last = toolEnded("a", "A");
  reply("e1", [answer], last.id);

  expect(messages()).toEqual([
    { role: "user", content: [userText("u1")] },
    { role: "assistant", content: [answer, toolUse("a"), toolUse("b")] },
    { role: "user", content: [toolResult("a", "A"), { ...toolResult("b", "B failed"), is_error: true }] },
    { role: "assistant", content: [answer] },
  ]);
});

test("only the first tool.ended per call counts", () => {
  const user = append("msg.user", { text: "u1", clientId: "u1" });
  reply("e1", [toolUse("a")], user.id);
  toolEnded("a", "first");
  toolEnded("a", "late", "aborted");

  expect(messages().at(-1)).toEqual({ role: "user", content: [toolResult("a", "first")] });
});

test("a steer sent mid-step joins the step's results, after them", () => {
  const user = append("msg.user", { text: "u1", clientId: "u1" });
  append("execution.started", { executionId: "e1" });
  reply("e1", [toolUse("a")], user.id);
  const steer = append("msg.user", { text: "look at b too", clientId: "s", delivery: "steer" });
  toolEnded("a", "A");
  reply("e1", [answer], steer.id);

  expect(messages().slice(2)).toEqual([
    { role: "user", content: [toolResult("a", "A"), userText("look at b too")] },
    { role: "assistant", content: [answer] },
  ]);
});

test("a queued message waits for its execution to end, then follows its last item", () => {
  const user = append("msg.user", { text: "u1", clientId: "u1" });
  append("execution.started", { executionId: "e1" });
  reply("e1", [toolUse("a")], user.id);
  append("msg.user", { text: "later", clientId: "q", delivery: "queue" });
  const steer = append("msg.user", { text: "now", clientId: "s" });
  toolEnded("a", "A");
  reply("e1", [answer], steer.id);
  const whileOpen = messages();
  append("execution.ended", { executionId: "e1", outcome: "done" });

  expect(whileOpen.at(-1)).toEqual({ role: "assistant", content: [answer] });
  expect(messages()).toEqual([...whileOpen, { role: "user", content: [userText("later")] }]);
});

test("a queued message sent while nothing runs goes in log order", () => {
  append("msg.user", { text: "u1", clientId: "u1", delivery: "queue" });

  expect(messages()).toEqual([{ role: "user", content: [userText("u1")] }]);
});

test("two replies in a row share one assistant turn (#9)", () => {
  const user = append("msg.user", { text: "u1", clientId: "u1" });
  const first = reply("e1", [thinking, answer], user.id);
  reply("e2", [answer], first.id);

  expect(messages()).toEqual([
    { role: "user", content: [userText("u1")] },
    { role: "assistant", content: [thinking, answer, answer] },
  ]);
});

// A user message, then a reply to it with thinking; returns the message.
function ask(question: string): ReturnType<typeof append> {
  const user = append("msg.user", { text: question, clientId: question });
  reply(question, [thinking, answer], user.id);
  return user;
}

test("after a redaction, only replies stored before it and after its target lose their thinking", () => {
  ask("before");
  const target = ask("secret");
  ask("after");
  append("event.redacted", { target: target.id, reason: "leak" });
  ask("later");

  const replies = messages().filter((message) => message.role === "assistant");
  // The reply to the target itself came after it, so it loses its thinking too.
  expect(replies.map((message) => message.content)).toEqual([[thinking, answer], [answer], [answer], [thinking, answer]]);
});

test("a redacted tool call counts from the reply that made it, and redacted thinking is dropped too", () => {
  const redactedThinking: Anthropic.ContentBlock = { type: "redacted_thinking", data: "opaque" };
  const user = append("msg.user", { text: "u1", clientId: "u1" });
  reply("e1", [thinking, toolUse("a")], user.id);
  const started = append("tool.started", { executionId: "e1", callId: "a", name: "read_file", input: {}, title: "", kind: "read" });
  const result = toolEnded("a", "A");
  reply("e1", [redactedThinking, answer], result.id);
  append("event.redacted", { target: started.id, reason: "leak" });

  const replies = messages().filter((message) => message.role === "assistant");
  expect(replies.map((message) => message.content)).toEqual([[thinking, toolUse("a")], [answer]]);
});

test("a redaction whose target isn't in the conversation drops nothing", () => {
  ask("u1");
  append("event.redacted", { target: "no-such-event", reason: "leak" });

  expect(messages().at(-1)).toEqual({ role: "assistant", content: [thinking, answer] });
});

// A copy that received the events reversed, its cursors numbered by that arrival.
function asCopyReceived(events: StoredEvent[]): StoredEvent[] {
  return [...events].reverse().map((event, index) => ({ ...event, cursor: index + 1 }));
}

const arrivalCases: Record<string, () => void> = {
  "a thinking drop after a redaction": () => {
    ask("before");
    const target = ask("secret");
    ask("after");
    append("event.redacted", { target: target.id, reason: "leak" });
    ask("later");
  },
  "a note": () => {
    exchange("Hi", [thinking, answer]);
    append("msg.system", { text: "The owner rewound the files." });
    exchange("Next", [answer]);
  },
  "a queued message": () => {
    const user = append("msg.user", { text: "u1", clientId: "u1" });
    append("execution.started", { executionId: "e1" });
    reply("e1", [toolUse("a")], user.id);
    append("msg.user", { text: "later", clientId: "q", delivery: "queue" });
    const result = toolEnded("a", "A");
    reply("e1", [answer], result.id);
    append("execution.ended", { executionId: "e1", outcome: "done" });
  },
  "a steer": () => {
    const user = append("msg.user", { text: "u1", clientId: "u1" });
    append("execution.started", { executionId: "e1" });
    reply("e1", [toolUse("a")], user.id);
    const steer = append("msg.user", { text: "look at b too", clientId: "s", delivery: "steer" });
    toolEnded("a", "A");
    reply("e1", [answer], steer.id);
  },
  "an effort change": () => {
    exchange("Hi", [thinking, answer]);
    append("thread.effort_changed", { effort: "low" });
    exchange("Again", [answer]);
  },
};

for (const [name, write] of Object.entries(arrivalCases)) {
  test(`${name} builds the same request whatever order a copy received it in`, () => {
    write();
    const events = threadEvents(db, "t1");
    const fromCopy = JSON.stringify(buildRequest(asCopyReceived(events), opts));
    expect(fromCopy).toBe(JSON.stringify(buildRequest(events, opts)));
  });
}

// A copied database's new identity (cloud.md FA2) counts again from 1 in the same epoch.
test("a thread a new identity carries on builds the same request as one identity alone", () => {
  function write(secondOrigin: string) {
    exchange("Hi", [thinking, answer]);
    origin = secondOrigin;
    append("msg.system", { text: "A note." });
    exchange("Again", [answer]);
    append("thread.effort_changed", { effort: "low" });
    ask("More");
  }
  write("node-b");
  const twoOrigins = threadEvents(db, "t1");
  freshThread();
  write("node-a");

  const fromTwoOrigins = JSON.stringify(buildRequest(asCopyReceived(twoOrigins), opts));

  expect(twoOrigins.at(-1)).toMatchObject({ origin: "node-b", originSeq: 8 });
  expect(fromTwoOrigins).toBe(JSON.stringify(buildRequest(threadEvents(db, "t1"), opts)));
});

test("on a copy, each exchange's request is a prefix of the next one's", () => {
  const copyMessages = () => buildRequest(asCopyReceived(threadEvents(db, "t1")), opts).messages;
  const steps = [
    () => exchange("Hi", [thinking, answer]),
    () => append("thread.effort_changed", { effort: "low" }),
    () => exchange("Again", [answer]),
    () => append("msg.system", { text: "A note." }),
    () => ask("More"),
  ];
  let before = copyMessages();
  for (const [index, step] of steps.entries()) {
    origin = index % 2 === 0 ? "node-a" : "node-b";
    step();
    const after = copyMessages();
    expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before));
    before = after;
  }
  expect(before.length).toBe(7);
});

// A provider that reuses an id makes a log whose reply follows its own call's
// result. Each item is placed once, so building a request can't recurse forever.
test("a reply that reuses an earlier call's id is placed once", () => {
  const call = { type: "tool_use", id: "toolu_same", name: "probe", input: {}, caller: { type: "direct" } } as Anthropic.ContentBlock;
  const user = append("msg.user", { text: "go", clientId: "go" });
  append("execution.started", { executionId: "e" });
  const first = reply("e", [call], user.id);
  const result = append("tool.ended", { executionId: "e", callId: "toolu_same", status: "completed", output: "1", ms: 0 });
  const second = reply("e", [call], result.id);
  append("tool.ended", { executionId: "e", callId: "toolu_same", status: "completed", output: "2", ms: 0 });

  const order = conversationOrder(threadEvents(db, "t1"));

  expect(order.map((event) => event.id)).toEqual([user.id, first.id, result.id, second.id]);
});
