import { APIConnectionError } from "@anthropic-ai/sdk";
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { Llm, LlmRequest, ToolDef } from "../../src/types.ts";

// These tests are about the drain, not permissions: every call may run.
const allowAll = () => [{ tool: "*", effect: "allow" as const }];

const clock = createClock();
let db: Database;

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function slowTool(name: string, ms: number): ToolDef {
  const run = async () => {
    await Bun.sleep(ms);
    return { output: `${name} finished` };
  };
  return { name, description: name, inputSchema: { type: "object" }, parse: (input) => input, kind: "edit", parallel: false, title: () => name, run };
}

const tools = [slowTool("slow", 50), slowTool("never", 60_000), slowTool("quick", 0)];

// Counts model requests, so a test can tell whether the drain started a new one.
function countingLlm(turns: FakeTurn[]): { llm: Llm; requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  const fake = createFakeLlm(turns);
  const llm: Llm = { listModels: fake.listModels, stream: (req, onEvent, signal) => (requests.push(req), fake.stream(req, onEvent, signal)) };
  return { llm, requests };
}

// One desk process: a reply loop over the shared log.
function desk(llm: Llm) {
  return createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools, ownerRules: allowAll });
}

function startThread(text: string) {
  const data = { title: "T", model: "m", effort: "medium", system: "s", workspace: realpathSync("/tmp"), tools: toApiTools(tools) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text, clientId: text } });
}

function types(): string[] {
  return threadEvents(db, "t1").map((event) => event.type);
}

async function until(condition: () => boolean) {
  while (!condition()) await Bun.sleep(1);
}

test("a drain lets a running command finish, asks nothing more, and the reply resumes after the restart", async () => {
  startThread("go");
  const first = countingLlm([{ text: "", toolCalls: [{ name: "slow", input: {} }, { name: "slow", input: {} }] }]);
  const before = desk(first.llm);
  before.start("t1");
  await until(() => types().includes("tool.started"));

  await before.drain();
  const ended = threadEvents(db, "t1").filter((event) => event.type === "tool.ended").map((event) => event.data);
  expect(ended).toMatchObject([
    { status: "completed", output: "slow finished" },
    { status: "aborted", output: "desk restarted after a code change before this ran" },
  ]);
  expect(first.requests.length).toBe(1);
  expect(types()).not.toContain("execution.ended");
  expect(before.isRunning("t1")).toBe(false);

  const second = countingLlm([{ text: "Both done." }]);
  const after = desk(second.llm);
  after.resume();
  await until(() => !after.isRunning("t1"));
  expect(types().slice(-4)).toEqual(["execution.ended", "execution.started", "msg.assistant", "execution.ended"]);
  expect(threadEvents(db, "t1").filter((event) => event.type === "execution.ended").map((event) => event.data)).toMatchObject([
    { outcome: "cut", drained: true },
    { outcome: "done" },
  ]);
  expect(second.requests.length).toBe(1);
});

test("a crash with no drain ends the open execution as a plain cut", async () => {
  startThread("go");
  const before = desk(countingLlm([{ text: "", toolCalls: [{ name: "never", input: {} }] }]).llm);
  before.start("t1");
  await until(() => types().includes("tool.started"));

  const after = desk(countingLlm([{ text: "back" }]).llm);
  after.resume();
  await until(() => !after.isRunning("t1"));
  const ended = threadEvents(db, "t1").filter((event) => event.type === "execution.ended").map((event) => event.data);
  expect(ended[0]).toEqual({ executionId: expect.any(String), outcome: "cut" });
});

test("a drain gives up on a command that outlasts the grace period", async () => {
  startThread("go");
  const before = desk(countingLlm([{ text: "", toolCalls: [{ name: "never", input: {} }] }]).llm);
  before.start("t1");
  await until(() => types().includes("tool.started"));

  const startedAt = Date.now();
  await before.drain(30);
  expect(Date.now() - startedAt).toBeLessThan(1000);
  expect(types()).not.toContain("tool.ended");
});

test("a message that arrives during a drain is answered by the next desk", async () => {
  startThread("hello");
  const first = countingLlm([]);
  const before = desk(first.llm);
  await before.drain();
  before.start("t1");
  await until(() => !before.isRunning("t1"));
  expect(first.requests.length).toBe(0);

  const after = desk(createFakeLlm([{ text: "Hi." }]));
  after.resume();
  await until(() => !after.isRunning("t1"));
  expect(types().slice(-3)).toEqual(["execution.started", "msg.assistant", "execution.ended"]);
});

test("a drain during the last allowed step leaves its skipped call paired and the execution open", async () => {
  startThread("go");
  const turns: FakeTurn[] = Array.from({ length: 100 }, () => ({ text: "", toolCalls: [{ name: "quick", input: {} }] }));
  const counted = countingLlm(turns);
  let draining: Promise<void> | undefined;
  const llm: Llm = {
    listModels: counted.llm.listModels,
    stream(req, onEvent, signal) {
      if (counted.requests.length === 99) draining = before.drain();
      return counted.llm.stream(req, onEvent, signal);
    },
  };
  const before = desk(llm);
  before.start("t1");
  await until(() => draining !== undefined);
  await draining;

  expect(types()).not.toContain("execution.ended");
  const last = threadEvents(db, "t1").at(-2)!;
  expect(last.type).toBe("tool.ended");
  expect(last.data).toMatchObject({ status: "aborted", output: "desk restarted after a code change before this ran" });
});

test("a drain during a retry wait sends no new model request, and the next desk answers", async () => {
  startThread("hi");
  let requests = 0;
  const llm: Llm = {
    listModels: createFakeLlm([]).listModels,
    async stream() {
      requests++;
      throw new APIConnectionError({ message: "connection dropped" });
    },
  };
  const before = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools, retryDelaysMs: [60_000], ownerRules: allowAll });
  before.start("t1");
  await until(() => requests === 1);
  await Bun.sleep(5);

  const startedAt = Date.now();
  await before.drain();
  expect(Date.now() - startedAt).toBeLessThan(1000);
  expect(requests).toBe(1);
  expect(types()).toEqual(["thread.created", "msg.user", "execution.started", "execution.drained"]);

  const after = desk(createFakeLlm([{ text: "Hi." }]));
  after.resume();
  await until(() => !after.isRunning("t1"));
  expect(types().slice(-3)).toEqual(["execution.started", "msg.assistant", "execution.ended"]);
});

test("a model call that fails after a drain began is not retried", async () => {
  startThread("hi");
  let requests = 0;
  const llm: Llm = {
    listModels: createFakeLlm([]).listModels,
    async stream() {
      requests++;
      await Bun.sleep(30);
      throw new APIConnectionError({ message: "connection dropped" });
    },
  };
  const before = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools, retryDelaysMs: [60_000], ownerRules: allowAll });
  before.start("t1");
  await until(() => requests === 1);

  const startedAt = Date.now();
  await before.drain();
  expect(Date.now() - startedAt).toBeLessThan(1000);
  expect(requests).toBe(1);
  expect(types()).toEqual(["thread.created", "msg.user", "execution.started", "execution.drained"]);
});

test("a drain cancels a call waiting for the owner, which can no longer allow it", async () => {
  startThread("go");
  const { llm } = countingLlm([{ text: "", toolCalls: [{ name: "quick", input: {} }] }]);
  const before = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools });
  before.start("t1");
  await until(() => types().includes("perm.asked"));
  const { askId } = threadEvents(db, "t1").find((event) => event.type === "perm.asked")!.data as { askId: string };

  const startedAt = Date.now();
  await before.drain();
  expect(Date.now() - startedAt).toBeLessThan(1000);
  expect(before.answer("t1", askId, "allow_once")).toBe("closed");
  const events = threadEvents(db, "t1");
  expect(events.filter((event) => event.type === "perm.answered").map((event) => event.data)).toEqual([{ askId, decision: "cancelled" }]);
  expect(events.at(-2)!.data).toMatchObject({ status: "aborted", output: "desk restarted after a code change before this ran" });
  expect(types()).not.toContain("execution.ended");
});

test("a drain waits for a rewind to release its thread, up to the grace period", async () => {
  startThread("hi");
  const replies = desk(countingLlm([]).llm);
  expect(replies.hold("t1")).toBe(true);
  let drained = false;
  const draining = replies.drain(60_000).then(() => (drained = true));
  await Bun.sleep(20);
  expect(drained).toBe(false);
  replies.release("t1");
  await draining;

  const other = desk(countingLlm([]).llm);
  expect(other.hold("t1")).toBe(true);
  const startedAt = Date.now();
  await other.drain(30);
  expect(Date.now() - startedAt).toBeLessThan(1000);
});

// The model chooses a call's name, and desk's own `*: ask` row puts a card in front of an unknown one.
test("a card open for a call named like an Object.prototype member still ends with text, at Stop, a drain and a resume", async () => {
  const names = ["__proto__", "constructor", "toString"];
  const toolCalls = names.map((name) => ({ name, input: {} }));
  const noOwnerRules = (llm: Llm) => createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools });
  const outputs = () => threadEvents(db, "t1").filter((event) => event.type === "tool.ended").map((event) => (event.data as { output: unknown }).output);

  startThread("go");
  const stopped = noOwnerRules(createFakeLlm([{ text: "", toolCalls }]));
  stopped.start("t1");
  await until(() => types().includes("perm.asked"));
  await stopped.stop("t1");
  expect(outputs()).toEqual(names.map(() => "Stopped by the user before this finished."));

  db = openDb(":memory:");
  migrate(db, coreMigrations);
  startThread("go");
  const drained = noOwnerRules(createFakeLlm([{ text: "", toolCalls }]));
  drained.start("t1");
  await until(() => types().includes("perm.asked"));
  await drained.drain(2000);
  expect(outputs()).toEqual(names.map(() => "desk restarted after a code change before this ran"));

  db = openDb(":memory:");
  migrate(db, coreMigrations);
  startThread("go");
  noOwnerRules(createFakeLlm([{ text: "", toolCalls }])).start("t1");
  await until(() => types().includes("perm.asked"));
  const after = noOwnerRules(createFakeLlm([{ text: "back" }]));
  after.resume();
  await until(() => !after.isRunning("t1"));
  expect(outputs()).toEqual(names.map(() => "desk restarted before this finished; it may or may not have taken effect"));
});

test("a drain right after Stop, on a tool that ignores Stop, is not marked clean: the call was cut off", async () => {
  startThread("go");
  const stubborn = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm: createFakeLlm([{ text: "", toolCalls: [{ name: "never", input: {} }] }]), bus: createBus(), maxTokens: 1000, tools, ownerRules: allowAll, stopGraceMs: 50 });
  stubborn.start("t1");
  await until(() => types().includes("tool.started"));
  const stopping = stubborn.stop("t1");
  await stubborn.drain(5000);
  await stopping;
  expect(types()).not.toContain("execution.drained");

  const after = desk(createFakeLlm([{ text: "carried on" }]));
  after.resume();
  await until(() => !after.isRunning("t1"));
  const ends = threadEvents(db, "t1").filter((event) => event.type === "execution.ended").map((event) => event.data);
  expect(ends[0]).toEqual({ executionId: expect.any(String), outcome: "cut" });
});
