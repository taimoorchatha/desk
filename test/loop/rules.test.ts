// The conversation rules from docs/spec/m2.md, proved on the real reply loop.
import { beforeEach, expect, test } from "bun:test";
import { APIError, APIUserAbortError } from "@anthropic-ai/sdk";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { Delivery, Llm, LlmRequest, ServerFrame, ToolDef } from "../../src/types.ts";

// These tests are about the loop, not permissions: every call may run.
const allowAll = () => [{ tool: "*", effect: "allow" as const }];

const clock = createClock();
let db: Database;
let workspace: string;
let onToolRun: Record<number, () => void>;
let onRequest: Record<number, () => void>;
let toolRuns: number;
let replies: ReturnType<typeof createReplies>;
let frames: ServerFrame[];

// A read-only tool that runs the test's callback for its Nth run, to send
// messages while a step's tools are running.
const probe: ToolDef = {
  name: "probe",
  description: "probe",
  inputSchema: { type: "object" },
  parse: (input) => input,
  kind: "read",
  parallel: true,
  title: () => "probe",
  run: async () => {
    onToolRun[++toolRuns]?.();
    return { output: `run ${toolRuns}` };
  },
};

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-rules-")));
  onToolRun = {};
  onRequest = {};
  toolRuns = 0;
});

function setup(llm: Llm, tools: ToolDef[], newThread = true) {
  const data = { title: "T", model: "m", effort: "medium", system: "s", workspace, tools: toApiTools(tools) };
  if (newThread) appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  const bus = createBus();
  frames = [];
  bus.subscribe((frame) => frames.push(frame));
  replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus, maxTokens: 1000, tools, stopGraceMs: 50, retryDelaysMs: [1, 1, 1], ownerRules: allowAll });
}

// The fake model, recording each request; an Error turn makes that call fail.
// onRequest[n] runs while request n streams.
function recordingLlm(turns: (FakeTurn | Error)[]) {
  const requests: LlmRequest[] = [];
  const fake = createFakeLlm(() => {
    const turn = turns[requests.length - 1]!;
    if (turn instanceof Error) throw turn;
    return turn;
  });
  const llm: Llm = {
    listModels: fake.listModels,
    stream(req, onEvent, signal) {
      requests.push(structuredClone(req));
      onRequest[requests.length]?.();
      return fake.stream(req, onEvent, signal);
    },
  };
  return { llm, requests };
}

function say(text: string, delivery?: Delivery) {
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text, clientId: text, delivery } });
  replies.start("t1");
}

async function ask(text: string) {
  say(text);
  while (replies.isRunning("t1")) await Bun.sleep(1);
}

function dataOf(type: string): any[] {
  return threadEvents(db, "t1").filter((event) => event.type === type).map((event) => event.data);
}

const probeCalls = (count: number): FakeTurn => ({ text: "", toolCalls: Array(count).fill({ name: "probe", input: {} }) });

function expectEachExtendsTheLast(requests: LlmRequest[]) {
  for (let n = 1; n < requests.length; n++) {
    const { messages: before, ...beforeRest } = requests[n - 1]!;
    const { messages: after, ...afterRest } = requests[n]!;
    expect(JSON.stringify(afterRest)).toBe(JSON.stringify(beforeRest));
    // Without its closing brackets, the earlier JSON may only be extended:
    // by new messages, or by more blocks in its last user turn.
    const beforeJson = JSON.stringify(before);
    const afterJson = JSON.stringify(after);
    expect(beforeJson.endsWith("]}]")).toBe(true);
    expect(afterJson.startsWith(beforeJson.slice(0, -3))).toBe(true);
    expect(afterJson.length).toBeGreaterThan(beforeJson.length);
  }
}

const lastTurnOf = (request: LlmRequest) => (request.messages.at(-1)!.content as any[]).map((b) => b.text ?? b.type);

test("every request is the one before it plus new content at the end", async () => {
  const { llm, requests } = recordingLlm([
    probeCalls(2), // a steer arrives while these run
    probeCalls(1), // a queued message, then a steer, arrive while this runs
    { text: "step 3" },
    { text: "answered later" },
    { ...probeCalls(1), stopReason: "max_tokens" },
    new Error("overloaded"),
    { ...probeCalls(1), stopReason: "refusal" },
    ...Array(100).fill(probeCalls(1)), // the step limit
    { text: "done" },
  ]);
  setup(llm, [probe]);
  onToolRun[1] = () => say("steer 1");
  onToolRun[3] = () => {
    say("later", "queue");
    say("now");
  };
  for (const text of ["u1", "u2", "u3", "u4", "u5", "u6"]) await ask(text);
  expect(requests).toHaveLength(108);
  expectEachExtendsTheLast(requests);

  const lastTurn = (n: number) => lastTurnOf(requests[n - 1]!);
  expect(lastTurn(2)).toEqual(["tool_result", "tool_result", "steer 1"]);
  expect(lastTurn(3)).toEqual(["tool_result", "now"]);
  expect(lastTurn(4)).toEqual(["later"]);
  expect(lastTurn(7)).toEqual(["tool_result", "u3", "u4"]);
  // u1, the queued message, then one each for u2 to u6: never a duplicate.
  expect(dataOf("execution.started")).toHaveLength(7);
});

// Each bad ending is on step `badStep`; a steer arrives while it streams.
const badEndings: [string, number, FakeTurn | Error][] = [
  ["fails", 2, new Error("overloaded")],
  ["is refused with tool_use", 2, { ...probeCalls(1), stopReason: "refusal" }],
  ["hits the step limit", 100, probeCalls(1)],
];
test.each(badEndings)("a steer sent during a step that %s gets one new execution", async (_, badStep, badTurn) => {
  const { llm, requests } = recordingLlm([...Array(badStep - 1).fill(probeCalls(1)), badTurn, { text: "answered" }]);
  setup(llm, [probe]);
  onRequest[badStep] = () => say("steer");
  await ask("go");

  expect(dataOf("execution.started")).toHaveLength(2);
  expect(lastTurnOf(requests.at(-1)!)).toEqual(["tool_result", "steer"]);
  expect(dataOf("msg.assistant").at(-1).content).toEqual([{ type: "text", text: "answered", citations: null }]);
  expectEachExtendsTheLast(requests);
});

test("a message queued during an execution that fails gets one new execution", async () => {
  const { llm, requests } = recordingLlm([probeCalls(1), new Error("overloaded"), { text: "answered" }]);
  setup(llm, [probe]);
  onToolRun[1] = () => say("later", "queue");
  await ask("go");

  expect(dataOf("execution.started")).toHaveLength(2);
  expect(lastTurnOf(requests.at(-1)!)).toEqual(["tool_result", "later"]);
  expectEachExtendsTheLast(requests);
});

test("a step's answer and its tool.started events are stored together or not at all", async () => {
  db.run("CREATE TRIGGER no_tools BEFORE INSERT ON events WHEN NEW.type = 'tool.started' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  setup(recordingLlm([probeCalls(1)]).llm, [probe]);
  await ask("go");

  const types = threadEvents(db, "t1").map((event) => event.type);
  expect(types).toEqual(["thread.created", "msg.user", "execution.started", "execution.ended"]);
  expect(dataOf("execution.ended")[0]).toMatchObject({ outcome: "failed", error: expect.stringContaining("disk full") });
});

test("a tool result that fails to store still leaves every tool_use paired", async () => {
  // Normal results fail to store; the aborts written when the execution fails succeed.
  db.run(`CREATE TRIGGER no_results BEFORE INSERT ON events WHEN NEW.type = 'tool.ended' AND instr(NEW.raw, '"completed"') > 0
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  const { llm, requests } = recordingLlm([probeCalls(2), { text: "answered" }]);
  setup(llm, [probe]);
  await ask("go");

  const types = threadEvents(db, "t1").map((event) => event.type);
  expect(types.slice(-3)).toEqual(["tool.ended", "tool.ended", "execution.ended"]);
  expect(dataOf("tool.ended").map((data) => data.status)).toEqual(["aborted", "aborted"]);
  expect(dataOf("execution.ended")[0]).toMatchObject({ outcome: "failed", error: expect.stringContaining("disk full") });

  await ask("again");
  expect(lastTurnOf(requests.at(-1)!)).toEqual(["tool_result", "tool_result", "again"]);
  expectEachExtendsTheLast(requests);
});

test("after a restart a file must be read again before it can be edited", async () => {
  writeFileSync(join(workspace, "a.txt"), "hello\n");
  setup(createFakeLlm([{ text: "", toolCalls: [{ name: "read_file", input: { path: "a.txt" } }] }, { text: "read" }]), builtinTools);
  await ask("read it");

  const edit = { name: "edit_file", input: { path: "a.txt", old_text: "hello", new_text: "bye" } };
  setup(createFakeLlm([{ text: "", toolCalls: [edit] }, { text: "refused" }]), builtinTools, false);
  await ask("edit it");

  expect(readFileSync(join(workspace, "a.txt"), "utf8")).toBe("hello\n");
  expect(dataOf("tool.ended").at(-1)).toMatchObject({ status: "error", output: expect.stringContaining("read it first") });
});

test("a steer during a tool gives exactly one execution", async () => {
  const { llm, requests } = recordingLlm([probeCalls(1), { text: "answered" }]);
  setup(llm, [probe]);
  onToolRun[1] = () => say("steer");
  await ask("go");

  expect(dataOf("execution.started")).toHaveLength(1);
  expect(requests).toHaveLength(2);
  expect(lastTurnOf(requests[1]!)).toEqual(["tool_result", "steer"]);
});

test("stop during streaming ends the execution stopped and the next message carries on", async () => {
  const { llm, requests } = recordingLlm([{ text: "slow", delayMs: 10_000 }, { text: "answered" }]);
  setup(llm, [probe]);
  say("go");
  while (requests.length === 0) await Bun.sleep(1);
  expect(await replies.stop("t1")).toBe(true);
  expect(replies.isRunning("t1")).toBe(false);
  expect(await replies.stop("t1")).toBe(false);

  const types = threadEvents(db, "t1").map((event) => event.type);
  expect(types).toEqual(["thread.created", "msg.user", "execution.started", "execution.ended"]);
  expect(dataOf("execution.ended")[0]).toEqual({ executionId: expect.any(String), outcome: "stopped" });
  await ask("again");
  expect(lastTurnOf(requests[1]!)).toEqual(["go", "again"]);
  expectEachExtendsTheLast(requests);
});

test("stop accepts the SDK's APIUserAbortError as an abort (#7)", async () => {
  const stream: Llm["stream"] = (_req, _onEvent, signal) =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new APIUserAbortError())));
  setup({ listModels: async () => [], stream }, [probe]);
  say("go");
  await replies.stop("t1");
  expect(dataOf("execution.ended")[0]).toMatchObject({ outcome: "stopped" });
});

test("a tool that ignores stop is abandoned after the grace period and its late result dropped", async () => {
  let started = false;
  let finishLate = () => {};
  const stubborn: ToolDef = {
    ...probe,
    name: "stubborn",
    parallel: false,
    run: () => {
      started = true;
      return new Promise((resolve) => (finishLate = () => resolve({ output: "late" })));
    },
  };
  const calls = [{ name: "stubborn", input: {} }, { name: "probe", input: {} }];
  const { llm, requests } = recordingLlm([{ text: "", toolCalls: calls }, { text: "answered" }]);
  setup(llm, [probe, stubborn]);
  say("go");
  while (!started) await Bun.sleep(1);
  say("steer");
  await replies.stop("t1");
  finishLate();
  await Bun.sleep(10);

  // Both calls end exactly once, the unstarted one included, and the steer waits.
  const stoppedOutput = "Stopped by the user before this finished.";
  expect(dataOf("tool.ended").map((data) => [data.status, data.output])).toEqual([["aborted", stoppedOutput], ["aborted", stoppedOutput]]);
  expect(dataOf("execution.ended")).toEqual([expect.objectContaining({ outcome: "stopped" })]);
  expect(toolRuns).toBe(0);
  expect(replies.isRunning("t1")).toBe(false);
  await ask("again");
  expect(lastTurnOf(requests[1]!)).toEqual(["tool_result", "tool_result", "steer", "again"]);
  expectEachExtendsTheLast(requests);
});

test("a tool that obeys stop still ends as aborted, keeping its own output", async () => {
  let started = false;
  const obedient: ToolDef = {
    ...probe,
    name: "obedient",
    parallel: false,
    run: (_input, ctx) => {
      started = true;
      return new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve({ output: "killed" })));
    },
  };
  const { llm } = recordingLlm([{ text: "", toolCalls: [{ name: "obedient", input: {} }] }]);
  setup(llm, [obedient]);
  say("go");
  while (!started) await Bun.sleep(1);
  await replies.stop("t1");

  expect(dataOf("tool.ended").map((data) => [data.status, data.output])).toEqual([["aborted", "killed"]]);
  expect(dataOf("execution.ended")).toEqual([expect.objectContaining({ outcome: "stopped" })]);
});

test("after a crash mid-tool, resume aborts the open call, never re-runs it, and the thread continues", async () => {
  let hangRuns = 0;
  const hangs: ToolDef = { ...probe, name: "hangs", parallel: false, run: () => (hangRuns++, new Promise(() => {})) };
  const calls = [{ name: "probe", input: {} }, { name: "hangs", input: {} }];
  const before = recordingLlm([{ text: "", toolCalls: calls }]);
  setup(before.llm, [probe, hangs]);
  say("go");
  while (hangRuns === 0) await Bun.sleep(1);

  // desk dies here: a fresh reply loop on the same database takes over.
  const after = recordingLlm([{ text: "carried on" }]);
  setup(after.llm, [probe, hangs], false);
  replies.resume();
  while (replies.isRunning("t1")) await Bun.sleep(1);

  expect(toolRuns).toBe(1);
  expect(hangRuns).toBe(1);
  const restarted = "desk restarted before this finished; it may or may not have taken effect";
  expect(dataOf("tool.ended").map((data) => [data.status, data.output])).toEqual([["completed", "run 1"], ["aborted", restarted]]);
  expect(dataOf("execution.ended").map((data) => data.outcome)).toEqual(["cut", "done"]);
  expect(dataOf("msg.assistant").at(-1).content).toEqual([{ type: "text", text: "carried on", citations: null }]);
  expect(lastTurnOf(after.requests[0]!)).toEqual(["tool_result", "tool_result"]);
  expectEachExtendsTheLast([...before.requests, ...after.requests]);
});

test("resume ends a reply cut mid-stream and asks again; with nothing open it does nothing", async () => {
  setup({ listModels: async () => [], stream: () => new Promise(() => {}) }, [probe]);
  say("go");

  const after = recordingLlm([{ text: "answered" }]);
  setup(after.llm, [probe], false);
  replies.resume();
  while (replies.isRunning("t1")) await Bun.sleep(1);
  replies.resume();

  expect(dataOf("execution.ended").map((data) => data.outcome)).toEqual(["cut", "done"]);
  expect(after.requests).toHaveLength(1);
  expect(after.requests[0]!.messages).toEqual([{ role: "user", content: [{ type: "text", text: "go" }] }]);
});

const overloaded = () => new APIError(undefined, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, undefined, undefined);

// The fake model, but the first `failures` calls stream "partial", then throw.
function flakyLlm(failures: number, error: () => unknown) {
  const { llm, requests } = recordingLlm(Array(10).fill({ text: "answered" }));
  const stream: Llm["stream"] = async (req, onEvent, signal) => {
    if (requests.length < failures) {
      requests.push(structuredClone(req));
      onEvent({ type: "text", delta: "partial" });
      throw error();
    }
    return llm.stream(req, onEvent, signal);
  };
  return { llm: { ...llm, stream }, requests };
}

test("a stream-level overloaded error is retried with a visible status, and the text starts over", async () => {
  const { llm, requests } = flakyLlm(1, overloaded);
  setup(llm, [probe]);
  await ask("go");

  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]!);
  const live = frames.filter((frame) => frame.type !== "event").map((frame: any) => frame.text ?? frame.delta);
  // No text from the failed attempt follows the empty snapshot.
  const restart = live.indexOf("");
  expect(live[restart + 1]).toStartWith("Overloaded");
  expect(live[restart + 1]).toContain("retrying in 1s (1 of 3)");
  expect(live.slice(restart + 2).join("")).toBe("answered");
  expect(dataOf("execution.ended")).toEqual([expect.objectContaining({ outcome: "done" })]);
  expect(dataOf("msg.assistant")).toHaveLength(1);
});

test("after three retries the reply fails, and a bad request is never retried", async () => {
  setup(flakyLlm(10, overloaded).llm, [probe]);
  await ask("go");
  expect(dataOf("execution.ended")[0]).toMatchObject({ outcome: "failed", error: expect.stringContaining("Overloaded") });
  expect(frames.filter((frame) => frame.type === "live.status")).toHaveLength(3);

  const badRequest = () => APIError.generate(400, { type: "error", error: { type: "invalid_request_error", message: "bad" } }, undefined, new Headers());
  setup(flakyLlm(10, badRequest).llm, [probe], false);
  await ask("again");
  expect(frames.filter((frame) => frame.type === "live.status")).toHaveLength(0);
});

test("stop during a retry-after wait stops at once and never retries", async () => {
  const rateLimited = () => APIError.generate(429, { type: "error", error: { type: "rate_limit_error" } }, undefined, new Headers({ "retry-after": "60" }));
  const { llm, requests } = flakyLlm(10, rateLimited);
  setup(llm, [probe]);
  say("go");
  while (!frames.some((frame) => frame.type === "live.status")) await Bun.sleep(1);

  expect(await replies.stop("t1")).toBe(true);
  expect(requests).toHaveLength(1);
  expect(dataOf("execution.ended")[0]).toMatchObject({ outcome: "stopped" });
  expect(frames.find((frame) => frame.type === "live.status")).toMatchObject({ text: expect.stringContaining("retrying in 60s") });
});

test("a queued message waits for the running reply, then runs", async () => {
  const { llm, requests } = recordingLlm([probeCalls(1), { text: "first" }, { text: "second" }]);
  setup(llm, [probe]);
  onToolRun[1] = () => say("later", "queue");
  await ask("go");

  expect(lastTurnOf(requests[1]!)).toEqual(["tool_result"]);
  expect(lastTurnOf(requests[2]!)).toEqual(["later"]);
  expect(dataOf("execution.started")).toHaveLength(2);
  expectEachExtendsTheLast(requests);
});

test("the prefix property holds through steer, queue, retry, stop and resume", async () => {
  let hangRuns = 0;
  const hangs: ToolDef = { ...probe, name: "hangs", parallel: false, run: () => (hangRuns++, new Promise(() => {})) };
  const { llm, requests } = recordingLlm([
    probeCalls(1), // a steer and a queued message arrive while it runs
    overloaded(), // retried
    { text: "a1" },
    { text: "a2" }, // the queued message's own execution
    { text: "slow", delayMs: 10_000 }, // stopped
    { text: "", toolCalls: [{ name: "hangs", input: {} }] }, // desk dies during this tool
    { text: "a3" }, // after resume
  ]);
  setup(llm, [probe, hangs]);
  onToolRun[1] = () => {
    say("steer");
    say("queued", "queue");
  };
  await ask("u1");
  say("u2");
  while (requests.length < 5) await Bun.sleep(1);
  await replies.stop("t1");
  say("u3");
  while (hangRuns === 0) await Bun.sleep(1);
  setup(llm, [probe, hangs], false);
  replies.resume();
  while (replies.isRunning("t1")) await Bun.sleep(1);

  expect(requests).toHaveLength(7);
  expect(requests[2]).toEqual(requests[1]!);
  expectEachExtendsTheLast(requests.filter((_, n) => n !== 2));
  expect(dataOf("execution.ended").map((data) => data.outcome)).toEqual(["done", "done", "stopped", "cut", "done"]);
  expect(lastTurnOf(requests[5]!)).toEqual(["u2", "u3"]);
  expect(hangRuns).toBe(1);
});

test.each(["is stopped", "fails"])("a rewind note keeps its place when the request carrying it %s and a message follows", async (ending) => {
  const cut = ending === "fails" ? new Error("bad request") : { text: "slow", delayMs: 10_000 };
  const { llm, requests } = recordingLlm([{ text: "hello" }, cut, { text: "ok" }]);
  setup(llm, [probe]);
  await ask("hi");
  appendEvent(db, "node-a", clock, { thread: "t1", type: "checkpoint.restored", data: { checkpointEventId: "c1", files: ["a.txt"] } });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.system", data: { text: "rewound" } });
  say("A");
  while (requests.length < 2) await Bun.sleep(1);
  if (ending === "is stopped") await replies.stop("t1");
  while (replies.isRunning("t1")) await Bun.sleep(1);
  await ask("B");

  expect(requests).toHaveLength(3);
  expectEachExtendsTheLast(requests);
  expect(lastTurnOf(requests[2]!)).toEqual(["A", "Files the rewind restored:\na.txt", "rewound", "B"]);
});
