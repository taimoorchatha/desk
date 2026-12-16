// The reply loop takes a checkpoint before a step that may change files.
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { ToolDef } from "../../src/types.ts";

const clock = createClock();
let db: Database;
let workspace: string;
let log: string[];

function tool(name: string, parallel: boolean): ToolDef {
  const run = async () => {
    log.push(`run ${name}`);
    return { output: name };
  };
  return { name, description: name, inputSchema: { type: "object" }, parse: (input) => input, kind: "other", parallel, title: () => name, run };
}
const tools = [tool("look", true), tool("change", false)];
const call = (...names: string[]): FakeTurn => ({ text: "", toolCalls: names.map((name) => ({ name, input: {} })) });

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-ckloop-")));
  log = [];
});

async function run(turns: FakeTurn[], checkpoint: (workspace: string) => Promise<string>) {
  const data = { title: "T", model: "m", effort: "medium", system: "s", workspace, tools: toApiTools(tools) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  const ownerRules = () => [{ tool: "*", effect: "allow" as const }];
  const llm = createFakeLlm(turns);
  const replies = createReplies({ db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools, ownerRules, checkpoint });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "go", clientId: "go" } });
  replies.start("t1");
  while (replies.isRunning("t1")) await Bun.sleep(1);
}

test("a step with a call that isn't parallel is checkpointed before its tools run; a read-only step isn't", async () => {
  const checkpoint = async (folder: string) => {
    log.push(`snapshot ${folder === workspace}`);
    return "commit-1";
  };
  await run([call("look"), call("look", "change"), { text: "done" }], checkpoint);
  expect(log).toEqual(["run look", "snapshot true", "run look", "run change"]);
  const events = threadEvents(db, "t1");
  const checkpoints = events.filter((event) => event.type === "checkpoint.created");
  expect(checkpoints.map((event) => event.data)).toEqual([{ executionId: expect.any(String), step: 2, commit: "commit-1" }]);
  const firstResultOfStep2 = events.filter((event) => event.type === "tool.ended")[1]!;
  expect(checkpoints[0]!.cursor).toBeLessThan(firstResultOfStep2.cursor);
});

test("a failed snapshot is reported, and the step still runs", async () => {
  await run([call("change"), { text: "done" }], () => Promise.reject(new Error("no git")));
  expect(log).toEqual(["run change"]);
  expect(threadEvents(db, "t1").some((event) => event.type === "checkpoint.created")).toBe(false);
});
