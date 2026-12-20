// Automatic compaction inside a reply (docs/spec/compaction.md, decisions 5
// and 6): between two steps, through createReplies, on the fake model.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { THRASHING } from "../../src/compaction/auto.ts";
import { SUMMARY_PROMPT } from "../../src/compaction/prompt.ts";
import { config } from "../../src/config.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { SUMMARY_HEADER } from "../../src/loop/compacted.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { Llm, LlmRequest, ToolDef } from "../../src/types.ts";

const clock = createClock();
const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-compaction-loop-")));
const savedHome = config.home;
const allowAll = () => [{ tool: "*", effect: "allow" as const }];
const run: ToolDef["run"] = async () => ({ output: "a page of output" });
const probe: ToolDef = { name: "probe", description: "probe", inputSchema: { type: "object" }, parse: (input) => input, kind: "read", parallel: true, title: () => "probe", run };
// Over 800 tokens, the trigger of the 1,000-token window settings.json gives the fake.
const big = { input: 900, output: 5, cacheRead: 0, cacheWrite: 0 };
const step: FakeTurn = { text: "", toolCalls: [{ name: "probe", input: {} }], usage: big };
const summary: FakeTurn = { text: "<summary>S.</summary>" };
let db: Database;

// settings.json follows config.home, so the owner's own file is never read.
beforeAll(() => {
  config.home = home;
  writeFileSync(join(home, "settings.json"), JSON.stringify({ compaction: { windows: { fake: 1000 } } }));
});

afterAll(() => {
  config.home = savedHome;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  const data = { title: "T", model: "fake", effort: "medium", system: "s", workspace: home, tools: toApiTools([probe]) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "go", clientId: "go" } });
});

function isSummaryRequest(request: LlmRequest): boolean {
  const last = request.messages.at(-1)!.content as { type: string; text?: string }[];
  return last.some((block) => block.text?.startsWith(SUMMARY_PROMPT));
}

// The fake, with the steps' turns and the summaries' apart, recording each
// step's request.
function model(steps: FakeTurn[], summaryTurn = summary): { llm: Llm; requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  const llm = createFakeLlm((request) => (isSummaryRequest(request) ? summaryTurn : steps[requests.push(request) - 1]!));
  return { llm, requests };
}

function desk(llm: Llm, bus = createBus()) {
  return createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus, maxTokens: 1000, tools: [probe], ownerRules: allowAll, retryDelaysMs: [] });
}

const events = () => threadEvents(db, "t1");
const ofType = (type: string) => events().filter((event) => event.type === type);

async function until(condition: () => boolean) {
  while (!condition()) await Bun.sleep(1);
}

test("a tool loop compacts between two steps and goes on from the summary", async () => {
  const { llm, requests } = model([step, { text: "Done." }]);
  const replies = desk(llm);
  replies.start("t1");
  await until(() => !replies.isRunning("t1"));

  const types = events().map((event) => event.type).filter((type) => type !== "execution.started");
  expect(types.slice(1)).toEqual(["msg.user", "msg.assistant", "tool.started", "tool.ended", "context.compacted", "msg.assistant", "execution.ended"]);
  const [started] = ofType("execution.started");
  expect(ofType("context.compacted")[0]!.data).toMatchObject({ by: "auto", how: "desk", executionId: (started!.data as { executionId: string }).executionId });
  const first = requests[1]!.messages[0]!.content as { text: string }[];
  expect(first[0]!.text.startsWith(SUMMARY_HEADER)).toBe(true);
  expect(ofType("execution.ended")[0]!.data).toMatchObject({ outcome: "done" });
  expect(ofType("execution.ended")[0]!.data).not.toHaveProperty("error");
});

test("a run that refills the window ends after three compactions with the thrashing error", async () => {
  const { llm } = model(Array.from({ length: 10 }, () => step));
  const replies = desk(llm);
  replies.start("t1");
  await until(() => !replies.isRunning("t1"));

  expect(ofType("context.compacted")).toHaveLength(3);
  expect(ofType("msg.assistant")).toHaveLength(4);
  expect(ofType("execution.ended")[0]!.data).toMatchObject({ outcome: "done", error: THRASHING });
});

// A summary slow enough to act on while it is written.
const slowSummary: FakeTurn = { text: "<summary>A slow summary.</summary>", chunks: 20, delayMs: 50 };

test("Stop during an automatic compaction ends the execution stopped, with nothing written for it", async () => {
  const bus = createBus();
  const replies = desk(model([step, { text: "never" }], slowSummary).llm, bus);
  let stopping: Promise<boolean> | undefined;
  bus.subscribe((frame) => {
    if (frame.type === "compaction.live" && frame.state === "running") stopping = replies.stop("t1");
  });
  replies.start("t1");
  await until(() => stopping !== undefined);
  await stopping;

  expect(ofType("context.compacted")).toHaveLength(0);
  expect(ofType("context.compaction_failed")).toHaveLength(0);
  expect(ofType("execution.ended")[0]!.data).toMatchObject({ outcome: "stopped" });
});

test("a drain during an automatic compaction leaves the execution open, and resume repairs it", async () => {
  const bus = createBus();
  const before = desk(model([step], slowSummary).llm, bus);
  let draining: Promise<void> | undefined;
  bus.subscribe((frame) => {
    if (frame.type === "compaction.live" && frame.state === "running") draining = before.drain();
  });
  before.start("t1");
  await until(() => draining !== undefined);
  await draining;
  await until(() => !before.isRunning("t1"));
  expect(ofType("context.compacted")).toHaveLength(0);
  expect(ofType("execution.drained")).toHaveLength(1);
  expect(ofType("execution.ended")).toHaveLength(0);

  const after = desk(model([{ text: "Back." }]).llm);
  after.resume();
  await until(() => ofType("execution.ended").length === 2);
  expect(ofType("execution.ended").map((event) => event.data)).toMatchObject([{ outcome: "cut", drained: true }, { outcome: "done" }]);
  expect(ofType("context.compacted")).toHaveLength(1);
});

// A compaction's tokens count toward YOLO's cap, so the compaction alone can
// reach it, and the step after it would be one nobody approved.
test("a YOLO chat whose automatic compaction reaches the cap ends before the next step", async () => {
  appendEvent(db, "node-a", clock, { thread: "t1", type: "perm.mode_changed", data: { mode: "yolo", by: "owner", capTokens: 1500 } });
  const costly: FakeTurn = { ...summary, usage: big };
  const { llm, requests } = model([step, { text: "never" }], costly);
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools: [probe], ownerRules: allowAll, retryDelaysMs: [], checkpoint: async () => "c1", freeBytes: () => 50 * 1024 ** 3 });
  replies.start("t1");
  await until(() => !replies.isRunning("t1"));

  expect(requests).toHaveLength(1);
  expect(ofType("context.compacted")).toHaveLength(1);
  expect(ofType("execution.ended")[0]!.data).toMatchObject({ outcome: "done", error: expect.stringContaining("spending cap was reached") });
  expect(ofType("perm.mode_changed").at(-1)!.data).toMatchObject({ mode: "default", by: "cap" });
});

test("reply.ts stays under 500 lines", () => {
  const lines = readFileSync(join(import.meta.dir, "../../src/loop/reply.ts"), "utf8").split("\n").length;
  expect(lines).toBeLessThan(500);
});
