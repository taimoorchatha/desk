// The steps in one reply are capped by the owner's limits.replySteps in
// permissions.json, read as each execution starts; without it, 100.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { config } from "../../src/config.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies, type ReplyDeps } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { answerText } from "../../src/peers/release.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { StoredEvent, ToolDef } from "../../src/types.ts";

const clock = createClock();
const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-step-limit-")));
const owner = join(home, "permissions.json");
const savedHome = config.home;
const allowAll = () => [{ tool: "*", effect: "allow" as const }];
const run: ToolDef["run"] = async () => ({ output: "again" });
const probe: ToolDef = { name: "probe", description: "probe", inputSchema: { type: "object" }, parse: (input) => input, kind: "read", parallel: true, title: () => "probe", run };

// loadLimits follows config.home, so the owner's own file is never read.
beforeAll(() => (config.home = home));

afterAll(() => {
  config.home = savedHome;
  rmSync(home, { recursive: true, force: true });
});

// A model that calls probe on every turn, so only the step limit ends the reply.
async function loopForever(extra: Partial<ReplyDeps> = {}) {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const data = { title: "T", model: "m", effort: "medium", system: "s", workspace: home, tools: toApiTools([probe]) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  const turns = Array.from({ length: 101 }, () => ({ text: "", toolCalls: [{ name: "probe", input: {} }] }));
  const replies = createReplies({ db, node: "node-a", clock, llm: createFakeLlm(turns), bus: createBus(), maxTokens: 1000, tools: [probe], ownerRules: allowAll, ...extra });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "go", clientId: "go" } });
  replies.start("t1");
  while (replies.isRunning("t1")) await Bun.sleep(1);
  const events = threadEvents(db, "t1");
  const steps = events.filter((event) => event.type === "tool.ended").length;
  const ended = events.filter((event) => event.type === "execution.ended").map((event) => event.data);
  return { steps, ended };
}

test("replySteps: 2 ends an execution after two steps, with the value in the error", async () => {
  writeFileSync(owner, JSON.stringify({ rules: [], limits: { replySteps: 2 } }));
  const { steps, ended } = await loopForever();
  expect(steps).toBe(2);
  expect(ended).toEqual([expect.objectContaining({ outcome: "done", error: "step limit reached (2 steps)" })]);
});

test("a broken limits section keeps the 100-step limit", async () => {
  writeFileSync(owner, JSON.stringify({ rules: [], limits: { replySteps: 0 } }));
  const { steps, ended } = await loopForever();
  expect(steps).toBe(100);
  expect(ended).toEqual([expect.objectContaining({ outcome: "done", error: "step limit reached (100 steps)" })]);
});

// Tests pass their own limits, so a limit the owner tightened can't fail them.
test("a reply given its own limits never reads the owner's file", async () => {
  writeFileSync(owner, JSON.stringify({ rules: [], limits: { replySteps: 2 } }));
  const { steps } = await loopForever({ limits: () => DEFAULT_LIMITS });
  expect(steps).toBe(100);
});

test("an answer from a chat that hit its step limit says so, whatever the limit", () => {
  const peer = { message: "q1", kind: "ask", sender: "a", origin: "exec-1", originThread: "a", hops: 1 };
  const started = { type: "execution.started", data: { executionId: "x1", peer } };
  const ended = { type: "execution.ended", data: { executionId: "x1", outcome: "done", error: "step limit reached (2 steps)" } };
  const events = [started, ended] as StoredEvent[];
  expect(answerText(events, "q1", { id: "b", title: "b" })).toStartWith('Answer from chat "b" (b): step limit, 0 steps');
});
