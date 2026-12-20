import { beforeEach, expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import type { Database } from "bun:sqlite";
import { createClock } from "../../src/node/clock.ts";
import { alwaysRule } from "../../src/permissions/rules.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, eventsAfter, threadEvents } from "../../src/store/events.ts";
import { redact, redactableTypes } from "../../src/store/redact.ts";
import type { StoredEvent } from "../../src/types.ts";

const clock = createClock();
const SECRET = "sk-test-123";
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
let db: Database;

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function append(type: string, data: unknown): StoredEvent {
  return appendEvent(db, "node-a", clock, { thread: "t1", type, data });
}

function dataOf(event: StoredEvent): any {
  return threadEvents(db, "t1").find((stored) => stored.id === event.id)!.data;
}

function call(id: string, command: string): Anthropic.ContentBlock {
  return { type: "tool_use", id, name: "run_command", input: { command }, caller: { type: "direct" } };
}

const thinking: Anthropic.ContentBlock = { type: "thinking", thinking: `I will echo ${SECRET}`, signature: "sig" };

// A step that ran two commands, the first of which carries the secret.
function step() {
  const content = [thinking, { type: "text", text: `Running ${SECRET}`, citations: null }, call("a", `echo ${SECRET}`), call("b", "ls")];
  const reply = append("msg.assistant", { executionId: "e1", provider: "anthropic", model: "m", content, stopReason: "tool_use", usage });
  const startA = append("tool.started", { executionId: "e1", callId: "a", name: "run_command", input: { command: `echo ${SECRET}` }, title: `echo ${SECRET}`, kind: "execute" });
  const startB = append("tool.started", { executionId: "e1", callId: "b", name: "run_command", input: { command: "ls" }, title: "ls", kind: "execute" });
  return { reply, startA, startB };
}

// run_command's result: the output is clean, but its display copies the command.
function ended(callId: string, command: string): StoredEvent {
  const display = { type: "command", command, exitCode: 0, stdout: "", stderr: "" };
  return append("tool.ended", { executionId: "e1", callId, status: "completed", output: "Exit code 0.", ms: 5, display });
}

const secretInLog = () => JSON.stringify(eventsAfter(db, 0)).includes(SECRET);

test("a user message keeps clientId and delivery, and the redaction is logged", () => {
  const message = append("msg.user", { text: `my key is ${SECRET}`, clientId: "c1", delivery: "queue" });
  const redaction = redact(db, "node-a", clock, message, "leaked key")[0]!;

  expect(dataOf(message)).toEqual({ text: "[redacted]", clientId: "c1", delivery: "queue" });
  expect(redaction).toMatchObject({ type: "event.redacted", data: { target: message.id, reason: "leaked key" } });
  expect(threadEvents(db, "t1").at(-1)).toEqual(redaction);
  expect(secretInLog()).toBe(false);
});

test("a tool result keeps its pairing fields and loses its output and display", () => {
  const display = { type: "command", command: `echo ${SECRET}`, exitCode: 0, stdout: SECRET, stderr: "" };
  const ended = append("tool.ended", { executionId: "e1", callId: "a", status: "completed", output: SECRET, ms: 5, display });
  redact(db, "node-a", clock, ended, "leak");

  expect(dataOf(ended)).toEqual({ executionId: "e1", callId: "a", status: "completed", output: "[redacted]", ms: 5 });
  expect(secretInLog()).toBe(false);
});

test("redacting a tool call blanks its tool.started and its tool_use input together", () => {
  const { reply, startA, startB } = step();
  redact(db, "node-a", clock, startA, "leak");

  expect(dataOf(startA)).toEqual({ executionId: "e1", callId: "a", name: "run_command", input: {}, title: "[redacted]", kind: "execute" });
  expect(dataOf(startB).input).toEqual({ command: "ls" });
  // The turn keeps its other blocks; its thinking planned the call, so it goes.
  expect(dataOf(reply).content).toEqual([
    { type: "text", text: `Running ${SECRET}`, citations: null },
    { ...call("a", ""), input: {} },
    call("b", "ls"),
  ]);
  expect(JSON.stringify(dataOf(startA)) + JSON.stringify(dataOf(reply).content.slice(1))).not.toContain(SECRET);
});

test("an assistant turn keeps its pairing fields, blanks its text and every call it made", () => {
  const { reply, startA, startB } = step();
  redact(db, "node-a", clock, reply, "leak");

  expect(dataOf(reply)).toEqual({
    executionId: "e1",
    provider: "anthropic",
    model: "m",
    content: [{ type: "text", text: "[redacted]", citations: null }, { ...call("a", ""), input: {} }, { ...call("b", ""), input: {} }],
    stopReason: "tool_use",
    usage,
  });
  expect(dataOf(startA)).toMatchObject({ callId: "a", input: {}, title: "[redacted]" });
  expect(dataOf(startB)).toMatchObject({ callId: "b", input: {}, title: "[redacted]" });
  expect(secretInLog()).toBe(false);
});

test("redacting only a tool call also drops its result's display, which copies the input", () => {
  const { startA } = step();
  const [endA, endB] = [ended("a", `echo ${SECRET}`), ended("b", "ls")];
  redact(db, "node-a", clock, startA, "leak");

  expect(dataOf(endA)).toEqual({ executionId: "e1", callId: "a", status: "completed", output: "Exit code 0.", ms: 5 });
  expect(dataOf(endB).display.command).toBe("ls");
  // The turn's text is not part of the call, so it keeps the secret here.
  const toolEvents = eventsAfter(db, 0).filter((event) => event.type !== "msg.assistant");
  expect(JSON.stringify(toolEvents)).not.toContain(SECRET);
});

test("redacting only an assistant turn also drops the display of each call it made", () => {
  const { reply } = step();
  const [endA, endB] = [ended("a", `echo ${SECRET}`), ended("b", "ls")];
  redact(db, "node-a", clock, reply, "leak");

  expect(dataOf(endA)).toEqual({ executionId: "e1", callId: "a", status: "completed", output: "Exit code 0.", ms: 5 });
  expect(dataOf(endB).display).toBeUndefined();
  expect(secretInLog()).toBe(false);
});

// The runner quotes back arguments that weren't a JSON object, so the result
// copies the input and has to go with the call.
test("redacting a call whose arguments weren't an object also blanks the result that quoted them", () => {
  const raw = `{"content": "KEY=${SECRET}`;
  const content = [{ type: "tool_use", id: "a", name: "write_file", input: raw, caller: { type: "direct" } }];
  append("msg.assistant", { executionId: "e1", model: "m", content, stopReason: "tool_use", usage });
  const start = append("tool.started", { executionId: "e1", callId: "a", name: "write_file", input: raw, title: "write", kind: "edit" });
  const end = append("tool.ended", { executionId: "e1", callId: "a", status: "error", output: `The arguments for write_file weren't a JSON object: ${raw}`, ms: 1 });
  redact(db, "node-a", clock, start, "leak");

  expect(dataOf(end)).toEqual({ executionId: "e1", callId: "a", status: "error", output: "[redacted]", ms: 1 });
  expect(secretInLog()).toBe(false);
});

// The approval card shows the ask's summary, and "Always for this thread"
// copied the command into a rule, so both hold the secret too.
test("redacting a tool call blanks its ask and the rules an answer copied from it", () => {
  const { startA } = step();
  const command = `echo ${SECRET}*`;
  const asked = append("perm.asked", { executionId: "e1", callId: "a", askId: "k1", tool: "run_command", reason: "r", summary: command, asks: [command, "network"] });
  const commandRule = append("perm.rule", { rule: alwaysRule({ tool: "run_command", resource: command }) });
  const networkRule = append("perm.rule", { rule: alwaysRule({ tool: "run_command", resource: "network" }) });
  const otherAsk = append("perm.asked", { executionId: "e1", callId: "b", askId: "k2", tool: "run_command", reason: "r", summary: "ls", asks: ["ls"] });
  redact(db, "node-a", clock, startA, "leak");

  expect(dataOf(asked)).toEqual({ executionId: "e1", callId: "a", askId: "k1", tool: "run_command", reason: "r", summary: "[redacted]", asks: ["[redacted]", "network"] });
  expect(dataOf(commandRule)).toEqual({ rule: { tool: "run_command", match: "[redacted]", effect: "allow" } });
  expect(dataOf(networkRule).rule.match).toBe("network");
  expect(dataOf(otherAsk).summary).toBe("ls");
  const nonTurnEvents = eventsAfter(db, 0).filter((event) => event.type !== "msg.assistant");
  expect(JSON.stringify(nonTurnEvents)).not.toContain(SECRET);
});

test("if the event.redacted append fails, nothing is rewritten", () => {
  const message = append("msg.user", { text: SECRET, clientId: "c1" });
  db.run("CREATE TRIGGER no_redactions BEFORE INSERT ON events WHEN NEW.type = 'event.redacted' BEGIN SELECT RAISE(ABORT, 'disk full'); END");

  expect(() => redact(db, "node-a", clock, message, "leak")).toThrow("disk full");
  expect(dataOf(message).text).toBe(SECRET);
});

test("a summary is redacted from the log: its text, the owner's focus line, and a signed block", () => {
  const summary = [{ type: "text", text: `<summary>the key is ${SECRET}</summary>`, citations: null }];
  const block = [{ type: "compaction", content: `the key is ${SECRET}`, encrypted_content: null }];
  const base = { by: "owner", through: "x", model: "m", stopReason: "end_turn", usage, tokens: { before: 9, after: 3 } };
  const written = append("context.compacted", { ...base, how: "desk", content: summary, instructions: `keep ${SECRET}` });
  const signed = append("context.compacted", { ...base, how: "anthropic", content: block });
  const prepared = append("context.prepared", { through: "x", how: "desk", model: "m", content: summary, stopReason: "end_turn", usage, tokens: { before: 9, after: 3 } });

  for (const event of [written, signed, prepared]) redact(db, "node-a", clock, event, "leaked key");

  expect(dataOf(written)).toMatchObject({ how: "desk", through: "x", usage, instructions: "[redacted]", content: [{ type: "text", text: "[redacted]" }] });
  expect(dataOf(signed).content).toEqual([]);
  expect(dataOf(prepared).content).toEqual([{ type: "text", text: "[redacted]", citations: null }]);
  expect(secretInLog()).toBe(false);
});

test("redacting an applied compaction blanks the prepared summary it copied, and the other way round", () => {
  const summary = [{ type: "text", text: `<summary>the key is ${SECRET}</summary>`, citations: null }];
  const shared = { through: "x", how: "desk", model: "m", content: summary, stopReason: "end_turn", usage, tokens: { before: 9, after: 3 } };
  for (const redactedFirst of ["compacted", "prepared"]) {
    const prepared = append("context.prepared", shared);
    const compacted = append("context.compacted", { ...shared, by: "auto", prepared: prepared.id });
    redact(db, "node-a", clock, redactedFirst === "compacted" ? compacted : prepared, "leaked key");

    expect(dataOf(prepared).content).toEqual([{ type: "text", text: "[redacted]", citations: null }]);
    expect(dataOf(compacted).content).toEqual([{ type: "text", text: "[redacted]", citations: null }]);
  }
  expect(secretInLog()).toBe(false);
});

test("an observer pass and a reflection lose their notes and keep their range, model and usage", () => {
  const notes = [{ type: "text", text: `Date: 2026-12-20\n- (12:00) [medium] The key is ${SECRET}.`, citations: null }];
  const pass = append("om.observed", { from: null, through: "x", model: "claude-haiku-5-5", content: notes, usage, tokens: 6000 });
  const reflection = append("om.reflected", { through: pass.id, model: "claude-haiku-5-5", content: notes, usage });

  for (const event of [pass, reflection]) redact(db, "node-a", clock, event, "leaked key");

  const blank = [{ type: "text", text: "[redacted]", citations: null }];
  expect(dataOf(pass)).toEqual({ from: null, through: "x", model: "claude-haiku-5-5", content: blank, usage, tokens: 6000 });
  expect(dataOf(reflection)).toEqual({ through: pass.id, model: "claude-haiku-5-5", content: blank, usage });
  expect(redactableTypes).toEqual(expect.arrayContaining(["om.observed", "om.reflected"]));
  expect(secretInLog()).toBe(false);
});
