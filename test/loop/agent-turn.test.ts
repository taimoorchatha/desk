// A chat on an agent program, through the real reply loop: the fake agent
// runs as a real child inside desk's sandbox, and the model is never asked.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { conversationOrder } from "../../src/loop/request.ts";
import { needsReply } from "../../src/loop/unanswered.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { fakeAgent, fakeFound } from "../agents/fake-profile.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const clock = createClock();
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-agent-loop-")));
const home = join(base, "home");
const workspace = join(home, "ws");
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const temps: string[] = [];
const chunk = (text: string) => ({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
const permission = {
  toolCall: { toolCallId: "c1", title: "Run the tests", kind: "execute", rawInput: { command: "bun test" } },
  options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }, { optionId: "no", kind: "reject_once" }],
};
let db: Database;
let runs = 0;

beforeAll(() => {
  mkdirSync(workspace, { recursive: true });
  process.env.HOME = home;
});
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});
afterAll(() => {
  process.env.HOME = savedHome;
  for (const folder of [base, ...temps]) rmSync(folder, { recursive: true, force: true });
});

function agentChat(script: object, checkpoint = async () => "commit-1", agentOptionsFile?: string) {
  const thread = `t-agent-loop-${process.pid}-${++runs}`;
  const fake = fakeAgent(thread, script);
  temps.push(fake.temp);
  const data = { title: "T", model: "fake", effort: "high", system: "", workspace, tools: [], provider: "fake" };
  appendEvent(db, "node-a", clock, { thread, type: "thread.created", data });
  // A desk: a new one after a restart shares the log, not the agent process.
  const desk = () => {
    const agents = [{ profile: fake.profile, state: () => ({ on: true, found: fakeFound }) }];
    const llm = createFakeLlm([]); // never asked: an agent chat's reply runs on the agent
    return createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, agents, checkpoint, agentOptionsFile });
  };
  const replies = desk();
  const send = (text: string, on = replies) => {
    appendEvent(db, "node-a", clock, { thread, type: "msg.user", data: { text, clientId: text } });
    on.start(thread);
  };
  const events = () => threadEvents(db, thread);
  const dataOf = (type: string): any[] => events().filter((event) => event.type === type).map((event) => event.data);
  const idle = async (on = replies) => {
    await Bun.sleep(5);
    while (on.isRunning(thread)) await Bun.sleep(5);
  };
  return { ...fake, thread, replies, desk, send, events, dataOf, idle };
}

async function until(check: () => boolean) {
  while (!check()) await Bun.sleep(5);
}

describe.skipIf(noSandbox)("an agent chat on the reply loop", () => {
  test("a reply runs on the agent, and its tool events never make the loop answer again", async () => {
    const fake = agentChat({ prompts: [{ steps: [
      chunk("Running. "),
      { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Read a.txt", kind: "read", status: "completed", rawOutput: "hi" } },
      chunk("Done."),
    ] }] });
    fake.send("Read a.txt");
    await fake.idle();
    expect(fake.dataOf("execution.ended")).toEqual([{ executionId: expect.any(String), outcome: "done" }]);
    expect(fake.dataOf("execution.started")).toHaveLength(1);
    const order = conversationOrder(fake.events()).map((event) => event.type);
    expect(order).toEqual(["msg.user", "msg.assistant", "msg.assistant"]);
    expect(needsReply(fake.events())).toBe(false);
    expect(fake.dataOf("checkpoint.created")).toMatchObject([{ step: 1, commit: "commit-1", workspace }]);
  });

  test("a clean end with no text still answers the message, so the loop sends it to the agent once", async () => {
    const silent = { prompts: [{ steps: [] }] };
    const toolsOnly = { prompts: [{ steps: [{ update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Run bun test", kind: "execute", status: "completed", rawOutput: "ok" } }] }] };
    for (const script of [silent, toolsOnly]) {
      const fake = agentChat(script);
      fake.send("Run the tests.");
      await until(() => fake.dataOf("execution.ended").length > 0);
      await Bun.sleep(100);
      expect(fake.dataOf("execution.started")).toHaveLength(1);
      expect(fake.methods().filter((method) => method === "session/prompt")).toHaveLength(1);
      const [user] = fake.events().filter((event) => event.type === "msg.user");
      expect(fake.events().filter((event) => event.type === "msg.assistant")).toMatchObject([{ parent: user!.id, data: { content: [], provider: "fake", stopReason: "end_turn" } }]);
      expect(needsReply(fake.events())).toBe(false);
      await fake.replies.stop(fake.thread);
    }
  });

  test("snapshots() shows the agent's live text, and Stop keeps it and ends the call", async () => {
    const fake = agentChat({ cancelDelayMs: 20, prompts: [{ steps: [
      { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Think", kind: "think" } },
      chunk("Thinking it over. "),
      { sleep: 30000 },
    ] }] });
    fake.send("go");
    await until(() => fake.replies.snapshots().some((frame) => frame.type === "live.snapshot" && frame.text !== ""));
    expect(fake.replies.snapshots()).toMatchObject([{ type: "live.snapshot", thread: fake.thread, text: "Thinking it over. " }]);
    expect(await fake.replies.stop(fake.thread)).toBe(true);
    expect(fake.dataOf("execution.ended")).toMatchObject([{ outcome: "stopped" }]);
    expect(fake.dataOf("msg.assistant")).toMatchObject([{ content: [{ type: "text", text: "Thinking it over. " }], stopReason: "cancelled" }]);
    expect(fake.dataOf("tool.ended")).toMatchObject([{ status: "aborted", output: "Stopped by the user before this finished." }]);
    expect(fake.methods()).toContain("session/cancel");
  });

  test("Stop means stop even when the agent ends its turn another way, and a message sent meanwhile waits", async () => {
    const working = [chunk("Working. "), { sleep: 30000 }];
    const endsTurn = { ignoreCancel: true, prompts: [{ steps: working }] };
    const fails = { ignoreCancel: true, prompts: [{ steps: [...working, { error: { code: -32603, message: "interrupted" } }] }] };
    for (const script of [endsTurn, fails]) {
      const fake = agentChat(script);
      fake.send("first");
      await until(() => fake.replies.snapshots().some((frame) => frame.type === "live.snapshot" && frame.text !== ""));
      fake.send("second, sent mid-turn");
      expect(await fake.replies.stop(fake.thread)).toBe(true);
      await Bun.sleep(100);
      expect(fake.dataOf("execution.ended")).toMatchObject([{ outcome: "stopped" }]);
      expect(fake.dataOf("execution.started")).toHaveLength(1);
      expect(fake.methods().filter((method) => method === "session/prompt")).toHaveLength(1);
      expect(fake.dataOf("msg.assistant")).toMatchObject([{ content: [{ type: "text", text: "Working. " }] }]);
    }
  });

  test("the agent's permission request is the owner's card, and the answer reaches the agent as allow_once", async () => {
    const fake = agentChat({ prompts: [{ steps: [
      { permission },
      { update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: "all passed" } },
      chunk("The tests passed."),
    ] }] });
    fake.send("Run the tests");
    await until(() => fake.dataOf("perm.asked").length > 0);
    const [ask] = fake.dataOf("perm.asked");
    expect(ask).toMatchObject({ tool: "run_command", summary: "bun test", asks: ["network"] });
    expect(fake.replies.answer(fake.thread, ask.askId, "allow_once")).toBe("answered");
    await fake.idle();
    expect(fake.received().find((message) => message.method === "permission.answer")!.params).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    expect(fake.dataOf("tool.ended")).toMatchObject([{ status: "completed", output: "all passed" }]);
    expect(fake.dataOf("execution.ended")).toMatchObject([{ outcome: "done" }]);
  });

  test("a turn that ends done leaves no card open: one a drain cancelled, or one the agent gave up on", async () => {
    const fetch = { toolCall: { toolCallId: "c1", title: "Fetch x.test", kind: "fetch" }, options: permission.options };
    const drained = agentChat({ prompts: [{ steps: [chunk("Fetching. "), { permission: fetch }, chunk("Done.")] }] });
    drained.send("Fetch x.test");
    await until(() => drained.dataOf("perm.asked").length > 0);
    await drained.replies.drain(5000);
    const gaveUp = agentChat({ prompts: [{ steps: [{ permission: fetch, noWait: true }, { sleep: 200 }, chunk("Gave up waiting.")] }] });
    gaveUp.send("Fetch x.test");
    await gaveUp.idle();
    for (const fake of [drained, gaveUp]) {
      expect(fake.dataOf("execution.ended")).toMatchObject([{ outcome: "done" }]);
      const [ask] = fake.dataOf("perm.asked");
      expect(fake.dataOf("perm.answered")).toEqual([{ askId: ask.askId, decision: "cancelled" }]);
      expect(fake.dataOf("tool.ended")).toMatchObject([{ callId: ask.callId, status: "error" }]);
    }
    expect(gaveUp.replies.answer(gaveUp.thread, gaveUp.dataOf("perm.asked")[0].askId, "allow_once")).toBe("closed");
  });

  test("a crash leaves the owner's message waiting, and the loop doesn't try again on its own", async () => {
    const fake = agentChat({ prompts: [{ steps: [{ stderr: "panic: down" }, { crash: 1 }] }] });
    fake.send("go");
    await fake.idle();
    expect(fake.dataOf("execution.ended")).toMatchObject([{ outcome: "failed", error: "Fake agent exited (code 1): panic: down" }]);
    expect(fake.dataOf("execution.started")).toHaveLength(1);
    expect(needsReply(fake.events())).toBe(true);
  });

  test("a reply a drain caught before it began is left open, and the next desk's resume answers it", async () => {
    const fake = agentChat({ prompts: [{ steps: [chunk("Answered after the restart.")] }] });
    fake.send("go");
    await fake.replies.drain(1000);
    expect(fake.dataOf("execution.drained")).toHaveLength(1);
    expect(fake.dataOf("execution.ended")).toEqual([]);
    expect(fake.methods()).toEqual([]);

    const next = fake.desk();
    next.resume();
    await until(() => fake.dataOf("execution.ended").length === 2);
    expect(fake.dataOf("execution.ended")).toMatchObject([{ outcome: "cut", drained: true }, { outcome: "done" }]);
    expect(fake.dataOf("msg.assistant")).toMatchObject([{ content: [{ type: "text", text: "Answered after the restart." }] }]);
  });

  test("a drain that begins before the prompt is sent sends none, and leaves the reply for the next desk", async () => {
    let checkpointing = false;
    const slowCheckpoint = async () => {
      checkpointing = true;
      await Bun.sleep(300);
      return "commit-1";
    };
    const fake = agentChat({ prompts: [{ steps: [chunk("Answered during the drain.")] }] }, slowCheckpoint);
    fake.send("go");
    await until(() => checkpointing);
    await fake.replies.drain(10_000);
    expect(fake.methods()).not.toContain("session/prompt");
    expect(fake.dataOf("execution.drained")).toHaveLength(1);
    expect(fake.dataOf("execution.ended")).toEqual([]);
  });

  test("a drain lets a running agent turn finish", async () => {
    const fake = agentChat({ prompts: [{ steps: [chunk("Slow "), { sleep: 300 }, chunk("but done.")] }] });
    fake.send("go");
    await until(() => fake.methods().includes("session/prompt"));
    await fake.replies.drain(10_000);
    expect(fake.dataOf("execution.ended")).toMatchObject([{ outcome: "done" }]);
    expect(fake.dataOf("msg.assistant")).toMatchObject([{ content: [{ type: "text", text: "Slow but done." }] }]);
  });

  test("a turn runs when what the agent offered can't be remembered, since that file is only a cache", async () => {
    const model = { id: "model", name: "Model", category: "model", type: "select", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] };
    const unwritable = join(base, "no-such-folder", "agent-options.json");
    const fake = agentChat({ configOptions: [model], prompts: [{ steps: [chunk("hello")] }] }, undefined, unwritable);
    fake.send("hi");
    await fake.idle();
    expect(fake.dataOf("execution.ended")).toEqual([{ executionId: expect.any(String), outcome: "done" }]);
    expect(fake.methods().filter((method) => method === "session/prompt")).toHaveLength(1);
  });
});
