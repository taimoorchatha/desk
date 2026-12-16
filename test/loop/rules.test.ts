// The conversation rules from docs/spec/m2.md, proved on the real reply loop.
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { Delivery, Llm, LlmRequest, ToolDef } from "../../src/types.ts";

const clock = createClock();
let db: Database;
let workspace: string;
let onToolRun: Record<number, () => void>;
let onRequest: Record<number, () => void>;
let toolRuns: number;
let replies: ReturnType<typeof createReplies>;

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
  replies = createReplies({ db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools });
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
