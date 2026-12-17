// A side question in the reply loop (docs/spec/branches.md, "/btw"): its
// tools stay declared but never run, and its steps have the owner's own cap.
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REFUSED_OUTPUT } from "../../src/branches/btw.ts";
import { createBus, type Bus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies, type ReplyDeps } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS, type Limits } from "../../src/permissions/limits.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { AppendInput, LlmRequest, ToolDef } from "../../src/types.ts";

const clock = createClock();
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
let db: Database;
let bus: Bus;
let requests: LlmRequest[];
let ran: string[];
let checkpoints: string[];

// A tool that would change files, so a step that calls it would take a checkpoint.
const change: ToolDef = {
  name: "change",
  description: "change",
  inputSchema: { type: "object" },
  parse: (input) => input,
  kind: "edit",
  parallel: false,
  title: () => "change",
  run: async () => {
    ran.push("change");
    return { output: "changed" };
  },
};
const callsChange: FakeTurn = { text: "let me look", toolCalls: [{ name: "change", input: {} }] };

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  bus = createBus();
  requests = [];
  ran = [];
  checkpoints = [];
});

function write(input: AppendInput) {
  const event = appendEvent(db, "node-a", clock, input);
  bus.publish({ type: "event", event });
  return event;
}

// The main thread's first exchange, then a side question forked after it, as
// the btw route writes them, answered by `model`. Every call would ask the
// owner, and a step that may change files would take a checkpoint.
async function askOnTheSide(model: (req: LlmRequest) => FakeTurn, limits: Limits = DEFAULT_LIMITS) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-btw-loop-")));
  const created = { title: "Main", model: "m", effort: "medium", system: "s", workspace, tools: toApiTools([change]) };
  write({ thread: "main", type: "thread.created", data: created });
  const first = write({ thread: "main", type: "msg.user", data: { text: "first", clientId: "u1" } });
  const content = [{ type: "text", text: "one", citations: null }];
  const reply = write({ thread: "main", type: "msg.assistant", data: { executionId: "e1", model: "m", content, stopReason: "end_turn", usage }, parent: first.id });
  const branch = { chat: "main", from: "main", after: reply.id, through: reply.id, how: "btw" };
  write({ thread: "btw", type: "thread.created", data: { ...created, title: "New thread", kind: "btw", branch } });
  write({ thread: "btw", type: "msg.user", data: { text: "what did you say?", clientId: "q1" } });

  const llm = createFakeLlm((req) => {
    requests.push(structuredClone(req));
    return model(req);
  });
  const checkpoint = async (folder: string) => {
    checkpoints.push(folder);
    return "commit";
  };
  const ownerRules = () => [{ tool: "*", effect: "ask" as const }];
  const deps: ReplyDeps = { db, node: "node-a", clock, llm, bus, maxTokens: 1000, tools: [change], ownerRules, checkpoint, limits: () => limits };
  const replies = createReplies(deps);
  replies.start("btw");
  while (replies.isRunning("btw")) await Bun.sleep(2);
}

const ofType = (thread: string, type: string): any[] => threadEvents(db, thread).filter((event) => event.type === type).map((event) => event.data);

test("a side question's call ends refused with its reply: nothing asks, checkpoints or runs", async () => {
  const endsWithResult = (req: LlmRequest) => JSON.stringify(req.messages.at(-1)).includes("tool_result");
  await askOnTheSide((req) => (endsWithResult(req) ? { text: "from what we said" } : callsChange));

  const [started] = ofType("btw", "tool.started");
  expect(ofType("btw", "tool.ended")).toEqual([{ executionId: started.executionId, callId: started.callId, status: "error", output: REFUSED_OUTPUT, ms: 0 }]);
  expect([ran, checkpoints, ofType("btw", "perm.asked"), ofType("btw", "checkpoint.created")]).toEqual([[], [], [], []]);
  expect(ofType("btw", "execution.ended").map((data) => [data.outcome, data.error])).toEqual([["done", undefined]]);

  // The model reads the refusal and answers; the tools were declared all along.
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain(REFUSED_OUTPUT);
  expect(requests.map((req) => req.tools)).toEqual([toApiTools([change]), toApiTools([change])]);
  expect(ofType("main", "msg.assistant")).toHaveLength(1);
});

test("a side question that keeps calling tools ends after btw.maxSteps steps", async () => {
  await askOnTheSide(() => callsChange);
  expect(requests).toHaveLength(3);
  expect(ofType("btw", "execution.ended")).toEqual([expect.objectContaining({ outcome: "done", error: "the side question used its 3 steps" })]);
  expect(ran).toEqual([]);
});

test("the owner's btw.maxSteps caps a side question, not replySteps", async () => {
  await askOnTheSide(() => callsChange, { ...DEFAULT_LIMITS, replySteps: 1, btw: { maxAtOnce: 2, maxSteps: 2 } });
  expect(requests).toHaveLength(2);
  expect(ofType("btw", "execution.ended")).toEqual([expect.objectContaining({ outcome: "done", error: "the side question used its 2 steps" })]);
});
