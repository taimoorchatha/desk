// The reply loop takes a checkpoint before a step that may change files.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { shadowDir, snapshot } from "../../src/checkpoints/git.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createClock } from "../../src/node/clock.ts";
import { askChatTool, sendToChatTool } from "../../src/peers/tools.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";
import type { ToolDef } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";

const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-ckloop-home-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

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
const tools = [tool("look", true), tool("change", false), askChatTool, sendToChatTool];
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
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools, ownerRules, checkpoint });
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
  expect(checkpoints.map((event) => event.data)).toEqual([{ executionId: expect.any(String), step: 2, commit: "commit-1", workspace }]);
  const firstResultOfStep2 = events.filter((event) => event.type === "tool.ended")[1]!;
  expect(checkpoints[0]!.cursor).toBeLessThan(firstResultOfStep2.cursor);
});

test("a failed snapshot is reported, and the step still runs", async () => {
  await run([call("change"), { text: "done" }], () => Promise.reject(new Error("no git")));
  expect(log).toEqual(["run change"]);
  expect(threadEvents(db, "t1").some((event) => event.type === "checkpoint.created")).toBe(false);
});

const ask = { name: "ask_chat", input: { chat: "t2", question: "q" } };
const send = { name: "send_to_chat", input: { chat: "t2", text: "hi" } };

test("a step whose only ordered calls can't change files, ask_chat and send_to_chat, isn't checkpointed", async () => {
  const checkpoint = async () => {
    log.push("snapshot");
    return "commit-1";
  };
  await run([{ text: "", toolCalls: [ask, send] }, { text: "done" }], checkpoint);
  expect(log).toEqual([]);
  expect(threadEvents(db, "t1").some((event) => event.type === "checkpoint.created")).toBe(false);
});

test("a step with ask_chat beside a call that may change files is still checkpointed", async () => {
  const checkpoint = async () => {
    log.push("snapshot");
    return "commit-1";
  };
  await run([{ text: "", toolCalls: [ask, { name: "change", input: {} }] }, { text: "done" }], checkpoint);
  expect(log).toEqual(["snapshot", "run change"]);
  expect(threadEvents(db, "t1").filter((event) => event.type === "checkpoint.created")).toHaveLength(1);
});

// The commit the shadow repo's branch points to, once there is one.
function warmCommit(shadow: string): string | undefined {
  const branch = readFileSync(join(shadow, "HEAD"), "utf8").trim().replace("ref: ", "");
  return existsSync(join(shadow, branch)) ? readFileSync(join(shadow, branch), "utf8").trim() : undefined;
}

test("a new thread's workspace is snapshotted in the background, so its first writing step finds the repo warm", async () => {
  const write = { name: "write_file", input: { path: "notes.txt", content: "hi\n" } };
  let replies!: ReturnType<typeof createReplies>;
  let snapshots = 0;
  const desk = startDesk({
    replies: (core) => {
      const checkpoint = (folder: string) => {
        snapshots++;
        return snapshot(folder, { storeRoot: core.storeRoot });
      };
      const llm = createFakeLlm([{ text: "", toolCalls: [write] }, { text: "done" }]);
      replies = createReplies({ limits: () => DEFAULT_LIMITS, ...core, node: "node-test", llm, maxTokens: 1000, tools: [writeFileTool], checkpoint });
      return replies;
    },
  });
  try {
    const thread = ((await (await desk.api("/api/threads", {})).json()) as { id: string }).id;
    const shadow = shadowDir(desk.deps.defaults.workspace, desk.storeRoot);
    const deadline = Date.now() + 15_000;
    while (!existsSync(join(shadow, "HEAD")) || warmCommit(shadow) === undefined) {
      if (Date.now() > deadline) throw new Error("no background snapshot");
      await Bun.sleep(10);
    }
    expect(snapshots).toBe(0);

    await desk.api(`/api/threads/${thread}/messages`, { text: "write", clientId: "c1" });
    while (replies.isRunning(thread)) await Bun.sleep(5);
    const created = threadEvents(desk.db, thread).filter((event) => event.type === "checkpoint.created");
    expect(created.map((event) => (event.data as { commit: string }).commit)).toEqual([warmCommit(shadow)!]);
    expect(snapshots).toBe(1);
  } finally {
    desk.stop();
  }
});
