import { beforeEach, expect, test } from "bun:test";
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
import type { Llm, ToolDef } from "../../src/types.ts";

// These tests are about the loop, not permissions: every call may run.
const allowAll = () => [{ tool: "*", effect: "allow" as const }];

const clock = createClock();
let db: Database;
let workspace: string;

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-loop-")));
});

function testTool(name: string, parallel: boolean, run: ToolDef["run"]): ToolDef {
  const kind = parallel ? "read" : "edit";
  return { name, description: name, inputSchema: { type: "object" }, parse: (input) => input, kind, parallel, title: () => name, run };
}

// A thread that pins `tools`, with a reply loop that runs them.
function setup(turns: FakeTurn[], tools: ToolDef[] = builtinTools) {
  const data = { title: "T", model: "m", effort: "medium", system: "s", workspace, tools: toApiTools(tools) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  return createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm: createFakeLlm(turns), bus: createBus(), maxTokens: 1000, tools, ownerRules: allowAll });
}

async function ask(replies: ReturnType<typeof setup>, text: string) {
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text, clientId: text } });
  replies.start("t1");
  while (replies.isRunning("t1")) await Bun.sleep(1);
}

function dataOf(type: string): any[] {
  return threadEvents(db, "t1").filter((event) => event.type === type).map((event) => event.data);
}

test("read, then edit, then answer: each step is logged and the file changes", async () => {
  writeFileSync(join(workspace, "a.txt"), "hello\n");
  const replies = setup([
    { text: "", toolCalls: [{ name: "read_file", input: { path: "a.txt" } }] },
    { text: "", toolCalls: [{ name: "edit_file", input: { path: "a.txt", old_text: "hello", new_text: "bye" } }] },
    { text: "Done." },
  ]);
  await ask(replies, "change it");

  expect(readFileSync(join(workspace, "a.txt"), "utf8")).toBe("bye\n");
  const step = ["msg.assistant", "tool.started", "tool.ended"];
  const types = threadEvents(db, "t1").map((event) => event.type);
  // The edit claims a.txt for this chat while it works (chats talking to chats).
  const edit = ["msg.assistant", "tool.started", "file.claimed", "tool.ended"];
  expect(types).toEqual(["thread.created", "msg.user", "execution.started", ...step, ...edit, "msg.assistant", "execution.ended"]);
  expect(dataOf("tool.started")[1]).toMatchObject({ name: "edit_file", title: "edit a.txt", kind: "edit" });
  expect(dataOf("tool.ended").map((data) => data.status)).toEqual(["completed", "completed"]);
  expect(dataOf("execution.ended")).toEqual([{ executionId: expect.any(String), outcome: "done" }]);
});

test("neighbouring parallel calls run together; others run alone, in order", async () => {
  const log: string[] = [];
  const bothStarted = Promise.withResolvers<void>();
  function tool(name: string, parallel: boolean) {
    return testTool(name, parallel, async () => {
      log.push(`start ${name}`);
      if (log.length === 2) bothStarted.resolve();
      // Run alone, the first call would wait here for the whole timeout.
      await Promise.race([bothStarted.promise, Bun.sleep(200)]);
      log.push(`end ${name}`);
      return { output: name };
    });
  }
  const tools = [tool("a", true), tool("b", true), tool("c", false), tool("d", true)];
  const calls = ["a", "b", "c", "d"].map((name) => ({ name, input: {} }));
  await ask(setup([{ text: "", toolCalls: calls }, { text: "ok" }], tools), "go");

  expect(log).toEqual(["start a", "start b", "end a", "end b", "start c", "end c", "start d", "end d"]);
});

test("an unknown tool and bad input end as errors the model can read", async () => {
  const calls = [{ name: "nope", input: {} }, { name: "read_file", input: { path: 7 } }];
  await ask(setup([{ text: "", toolCalls: calls }, { text: "sorry" }]), "go");

  expect(dataOf("tool.started")[0]).toMatchObject({ name: "nope", title: "nope", kind: "other" });
  const [unknown, invalid] = dataOf("tool.ended");
  expect(unknown).toMatchObject({ status: "error", output: expect.stringMatching(/^There is no tool named nope\. The tools you can use: .*read_file/) });
  expect(invalid).toMatchObject({ status: "error", output: expect.stringContaining("Invalid input for read_file") });
  expect(dataOf("msg.assistant")).toHaveLength(2);
});

test.each([
  ["refusal", "the reply was refused"],
  ["max_tokens", "reply was cut off before this ran"],
])("a %s with tool_use runs nothing and still pairs every call", async (stopReason, output) => {
  let ran = 0;
  const probe = testTool("probe", false, async () => ({ output: String(++ran) }));
  const replies = setup([{ text: "", toolCalls: [{ name: "probe", input: {} }], stopReason }], [probe]);
  await ask(replies, "go");

  expect(ran).toBe(0);
  const types = threadEvents(db, "t1").map((event) => event.type);
  expect(types.slice(3)).toEqual(["msg.assistant", "tool.started", "tool.ended", "execution.ended"]);
  expect(dataOf("tool.ended")[0]).toMatchObject({ callId: "toolu_fake_1_1_1", status: "aborted", output });
  expect(dataOf("execution.ended")[0]).toMatchObject({ outcome: "done", error: expect.stringContaining(stopReason) });
});

test("the step limit ends the execution after 100 steps, without starting another", async () => {
  const probe = testTool("probe", true, async () => ({ output: "again" }));
  const turns = Array.from({ length: 101 }, () => ({ text: "", toolCalls: [{ name: "probe", input: {} }] }));
  await ask(setup(turns, [probe]), "loop forever");

  expect(dataOf("tool.ended")).toHaveLength(100);
  expect(dataOf("execution.ended")).toEqual([expect.objectContaining({ outcome: "done", error: "step limit reached (100 steps)" })]);
});

test("a change a refusal shows counts as seen only from the model's next turn", async () => {
  const notes = join(workspace, "notes.txt");
  writeFileSync(notes, "keep\nmine\n");
  // Stands in for a formatter, a checkout or the owner editing the file.
  const outside = testTool("outside", false, async () => {
    writeFileSync(notes, "keep\nmine\nOWNER LINE\n");
    return { output: "ok" };
  });
  const edit = { name: "edit_file", input: { path: "notes.txt", old_text: "mine", new_text: "MINE" } };
  // The model wrote this turn's write_file before it saw the edit's refusal.
  const write = { name: "write_file", input: { path: "notes.txt", content: "keep\nMINE\n" } };
  const replies = setup(
    [
      { text: "", toolCalls: [{ name: "read_file", input: { path: "notes.txt" } }] },
      { text: "", toolCalls: [{ name: "outside", input: {} }] },
      { text: "", toolCalls: [edit, write] },
      { text: "", toolCalls: [edit] },
      { text: "Done." },
    ],
    [...builtinTools, outside],
  );
  await ask(replies, "go");

  const ended = dataOf("tool.ended");
  expect(ended.map((data) => data.status)).toEqual(["completed", "completed", "error", "error", "completed"]);
  expect(ended[3].output).toStartWith("notes.txt changed since you read it, so this change was not made.");
  expect(readFileSync(notes, "utf8")).toBe("keep\nMINE\nOWNER LINE\n");
});

// After a compaction the request no longer holds the summarised calls, so only
// the chat's own log can tell that an id was used before.
test("a reply that reuses a tool id the chat already used is refused, and nothing of it is stored", async () => {
  const probe = testTool("probe", true, async () => ({ output: "ok" }));
  const fake = createFakeLlm(() => ({ text: "", toolCalls: [{ name: "probe", input: {} }] }));
  const stream: Llm["stream"] = async (request, onEvent, signal) => {
    const result = await fake.stream(request, onEvent, signal);
    return { ...result, content: result.content.map((block) => (block.type === "tool_use" ? { ...block, id: "toolu_same" } : block)) };
  };
  const data = { title: "T", model: "m", effort: "medium", system: "s", workspace, tools: toApiTools([probe]) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  const llm = { ...fake, stream };
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools: [probe], ownerRules: allowAll });
  await ask(replies, "go");

  expect(dataOf("msg.assistant")).toHaveLength(1);
  expect(dataOf("tool.started")).toHaveLength(1);
  expect(dataOf("execution.ended")[0]).toMatchObject({ outcome: "failed", error: expect.stringContaining("already used (toolu_same)") });
});
