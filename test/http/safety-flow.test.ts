// End to end through the routes and the real reply loop, on the fake model,
// which rejects a system message placed where the API would.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "../../src/checkpoints/git.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { threadEvents } from "../../src/store/events.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";
import type { Llm, LlmRequest, ToolDef } from "../../src/types.ts";
import { startDesk } from "./server.ts";

const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-flow-home-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

// Stands in for run_command: it runs until Stop, so a thread can end idle with a tool result last.
const untilStopped: ToolDef = {
  name: "run_command",
  description: "run",
  inputSchema: { type: "object" },
  parse: (input) => input,
  kind: "execute",
  parallel: false,
  title: () => "run",
  run: (_input, ctx) => new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve({ output: "stopped" }))),
};

let desk: ReturnType<typeof startDesk>;
afterEach(() => desk.stop());

async function flow(turns: FakeTurn[]) {
  const requests: LlmRequest[] = [];
  const fake = createFakeLlm(turns);
  const llm: Llm = {
    listModels: fake.listModels,
    stream(req, onEvent, signal) {
      requests.push(req);
      return fake.stream(req, onEvent, signal);
    },
  };
  let replies!: ReturnType<typeof createReplies>;
  desk = startDesk({
    replies: ({ db, bus, clock, storeRoot }) => {
      const checkpoint = (workspace: string) => snapshot(workspace, { storeRoot });
      replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-test", clock, llm, bus, maxTokens: 1000, tools: [writeFileTool, untilStopped], checkpoint });
      return replies;
    },
  });
  const created = await desk.api("/api/threads", { model: "claude-opus-5-5" });
  const thread = ((await created.json()) as { id: string }).id;
  const idle = async () => {
    while (replies.isRunning(thread)) await Bun.sleep(5);
  };
  const say = async (text: string) => {
    await desk.api(`/api/threads/${thread}/messages`, { text, clientId: text });
    await idle();
  };
  const events = (type: string) => threadEvents(desk.db, thread).filter((event) => event.type === type);
  const rewind = (checkpointEventId: string, files: string[]) => desk.api(`/api/threads/${thread}/rewind`, { checkpointEventId, files });
  return { thread, requests, say, events, rewind };
}

test("rewind restores files, and the next request extends the last one with the note placed validly", async () => {
  const write = { name: "write_file", input: { path: "notes2.txt", content: "hi\n" } };
  const t = await flow([{ text: "", toolCalls: [write] }, { text: "Done." }, { text: "Re-reading." }]);
  await t.say("create notes2.txt");
  const file = join(desk.deps.defaults.workspace, "notes2.txt");
  expect(existsSync(file)).toBe(true);

  const res = await t.rewind(t.events("checkpoint.created")[0]!.id, ["notes2.txt"]);
  expect(await res.json()).toEqual({ files: ["notes2.txt"] });
  expect(existsSync(file)).toBe(false);
  await t.say("what now?");

  const [, before, after] = t.requests;
  expect(after!.messages.slice(0, before!.messages.length)).toEqual(before!.messages);
  expect((after!.messages.at(-1)!.content as any[]).at(-1)).toEqual({ type: "text", text: (t.events("msg.system")[0]!.data as any).text });
  expect(t.events("execution.ended").map((event) => event.data)).toMatchObject([{ outcome: "done" }, { outcome: "done" }]);
});

test("an idle thread with a tool result last, its thinking dropped by a redaction, stays valid", async () => {
  const run = { name: "run_command", input: { command: "echo the key" } };
  const t = await flow([{ thinking: "I will echo sk-test-123", text: "", toolCalls: [run] }, { text: "Hi." }]);
  const said = t.say("my key is sk-test-123; echo it");
  while (t.events("tool.started").length === 0) await Bun.sleep(5);
  await desk.api(`/api/threads/${t.thread}/stop`, {});
  await said;
  const user = t.events("msg.user")[0]!;
  expect((await desk.api(`/api/threads/${t.thread}/redact`, { eventId: user.id, reason: "key" })).status).toBe(200);
  expect((await t.rewind(t.events("checkpoint.created")[0]!.id, [])).status).toBe(200);
  await t.say("never mind, just say hi");

  const last = t.requests.at(-1)!;
  expect(JSON.stringify(last)).not.toContain("sk-test-123");
  expect(JSON.stringify(last)).not.toContain("thinking");
  expect(last.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
  const callId = (t.events("tool.started")[0]!.data as any).callId;
  const note = { type: "text", text: (t.events("msg.system")[0]!.data as any).text };
  expect(last.messages[2]!.content).toMatchObject([{ type: "tool_result", tool_use_id: callId }, { type: "text", text: "never mind, just say hi" }, note]);
  expect(t.events("execution.ended").map((event) => event.data)).toMatchObject([{ outcome: "stopped" }, { outcome: "done" }]);
});

test("a message sent during a rewind waits for it, and its reply sees the note and keeps its files", async () => {
  const write = (path: string) => ({ text: "", toolCalls: [{ name: "write_file", input: { path, content: "x\n" } }] });
  const t = await flow([write("a.txt"), { text: "Done." }, write("b.txt"), { text: "Created b.txt." }]);
  await t.say("create a.txt");
  const ws = desk.deps.defaults.workspace;
  // Stands in for slow git: the restore waits until the test lets it go.
  let letGo!: () => void;
  const gate = new Promise<void>((resolve) => (letGo = resolve));
  const restore = desk.deps.checkpoints.restore;
  desk.deps.checkpoints.restore = async (workspace, commit) => (await gate, restore(workspace, commit));

  const rewinding = t.rewind(t.events("checkpoint.created")[0]!.id, ["a.txt"]);
  await Bun.sleep(50);
  const saying = t.say("create b.txt");
  await Bun.sleep(50);
  expect(t.events("msg.user")).toHaveLength(1);
  expect(t.requests).toHaveLength(2);
  letGo();
  expect((await rewinding).status).toBe(200);
  await saying;

  expect(existsSync(join(ws, "a.txt"))).toBe(false);
  expect(existsSync(join(ws, "b.txt"))).toBe(true);
  const types = threadEvents(desk.db, t.thread).map((event) => event.type);
  expect(types.slice(types.indexOf("checkpoint.restored"), types.indexOf("checkpoint.restored") + 3)).toEqual(["checkpoint.restored", "msg.system", "msg.user"]);
  const note = (t.events("msg.system")[0]!.data as any).text;
  expect((t.requests[2]!.messages.at(-1)!.content as any[]).map((block) => block.text)).toEqual(["create b.txt", "Files the rewind restored:\na.txt", note]);
});
