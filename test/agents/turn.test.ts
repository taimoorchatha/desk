// One agent chat's reply, on the fake agent running as a real child inside
// desk's sandbox, written to an in-memory log through desk's real writer and asks.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentTurns } from "../../src/agents/turn.ts";
import { branchView } from "../../src/branches/view.ts";
import { createBus } from "../../src/bus.ts";
import { createAsks } from "../../src/loop/asks.ts";
import { createCalls } from "../../src/loop/calls.ts";
import { createClock } from "../../src/node/clock.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { AppendInput, EventData, ServerFrame } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";
import { fakeAgent, fakeFound } from "./fake-profile.ts";

const clock = createClock();
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-agent-turn-")));
const home = join(base, "home");
const workspace = join(home, "ws");
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const temps: string[] = [];
const created: { stopAll(): void }[] = [];
const chunk = (text: string) => ({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
const allowOnce = [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }];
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
afterEach(() => created.splice(0).forEach((turns) => turns.stopAll()));
afterAll(() => {
  process.env.HOME = savedHome;
  for (const folder of [base, ...temps]) rmSync(folder, { recursive: true, force: true });
});

function chat(script: object, changes: Partial<EventData["thread.created"]> = {}, on = true) {
  const thread = `t-turn-${process.pid}-${++runs}`;
  const fake = fakeAgent(thread, script);
  temps.push(fake.temp);
  const frames: ServerFrame[] = [];
  const bus = createBus();
  bus.subscribe((frame) => frames.push(frame));
  const append = (...inputs: AppendInput[]) => inputs.forEach((input) => bus.publish({ type: "event", event: appendEvent(db, "n", clock, input) }));
  const eventsOf = (id: string) => branchView((each) => threadEvents(db, each), id);
  const { endCalls } = createCalls({ append, eventsOf, readEnvFiles: () => false, imagesIn: () => 0 });
  const asks = createAsks({ db, eventsOf, append, endCalls });
  const agents = [{ profile: fake.profile, state: () => ({ on, found: fakeFound }) }];
  const checkpoint = async () => "commit-1";
  const turns = createAgentTurns({ agents, db, bus, eventsOf, append, endCalls, asks, isDraining: () => false, checkpoint });
  created.push(turns);
  const data = { title: "T", model: "fake", effort: "high" as const, system: "", workspace, tools: [], provider: "fake", ...changes };
  append({ thread, type: "thread.created", data });
  const send = (text: string) => append({ thread, type: "msg.user", data: { text, clientId: text } });
  const reply = () => ({ executionId: crypto.randomUUID(), text: "", pending: "", endedCalls: new Set<string>(), stopped: false, controller: new AbortController() });
  const run = (live = reply()) => {
    append({ thread, type: "execution.started", data: { executionId: live.executionId } });
    return turns.run(thread, live, data);
  };
  const events = () => threadEvents(db, thread);
  const dataOf = (type: string): any[] => events().filter((event) => event.type === type).map((event) => event.data);
  return { ...fake, thread, turns, asks, append, send, run, reply, events, dataOf, frames, data };
}

describe("an agent turn", () => {
  test("handles names only chats on a known agent", () => {
    const { turns } = chat({});
    expect(turns.handles({ title: "T", model: "fake", effort: "high", system: "", provider: "fake" })).toBe(true);
    expect(turns.handles({ title: "T", model: "m", effort: "high", system: "", provider: "openai" })).toBe(false);
    expect(turns.handles({ title: "T", model: "m", effort: "high", system: "" })).toBe(false);
  });

  test("a side question or subtask is refused, and so is an agent that is off", async () => {
    const words = "This chat runs on Fake agent, which keeps its own history, so it can't take a side question or subtask.";
    const subtask = { chat: "c", from: "c", after: null, through: "x", how: "subtask" as const };
    expect(await chat({}, { branch: subtask }).run()).toMatchObject({ outcome: "failed", error: words });
    expect(await chat({}, { kind: "btw" }).run()).toMatchObject({ outcome: "failed", error: words });
    const off = chat({}, {}, false);
    expect(await off.run()).toMatchObject({ outcome: "failed", error: "This chat's agent, Fake agent, isn't available. Turn it on in Settings, Agents." });
    expect(off.methods()).toEqual([]);
  });
});

describe.skipIf(noSandbox)("an agent turn on the fake agent", () => {
  test("text runs split around a tool call, each answering the item before it", async () => {
    const read = chat({
      prompts: [{ steps: [
        chunk("Reading "), chunk("the file."),
        { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Read a.txt", kind: "read", status: "pending", rawInput: { path: "a.txt" } } },
        { update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "hello" } }] } },
        chunk("It says hello."),
      ] }],
    });
    read.send("Read a.txt");
    const ended = await read.run();
    expect(ended).toMatchObject({ outcome: "done" });
    expect(ended.error).toBeUndefined();
    const kinds = read.events().map((event) => event.type).filter((type) => ["msg.assistant", "tool.started", "tool.ended", "checkpoint.created", "agent.session"].includes(type));
    expect(kinds).toEqual(["checkpoint.created", "agent.session", "msg.assistant", "tool.started", "tool.ended", "msg.assistant"]);
    const [user] = read.events().filter((event) => event.type === "msg.user");
    const replies = read.events().filter((event) => event.type === "msg.assistant");
    expect(replies.map((event) => event.parent)).toEqual([user!.id, replies[0]!.id]);
    expect(replies.map((event) => (event.data as any).content)).toEqual([[{ type: "text", text: "Reading the file." }], [{ type: "text", text: "It says hello." }]]);
    expect(replies[1]!.data).toMatchObject({ provider: "fake", model: "fake", stopReason: "end_turn", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    expect(read.dataOf("tool.started")).toMatchObject([{ name: "fake:read", title: "Read a.txt", kind: "read", input: { path: "a.txt" } }]);
    expect(read.dataOf("tool.ended")).toMatchObject([{ status: "completed", output: "hello" }]);
    expect(read.dataOf("agent.session")).toEqual([{ agent: "fake", sessionId: "fake-session-1", cwd: workspace }]);
    expect(read.frames.some((frame) => frame.type === "live.text" && frame.delta.includes("Reading"))).toBe(true);
  });

  test("the prompt holds only what came after the agent's last reply, with shown notes", async () => {
    const fake = chat({ prompts: [{ steps: [chunk("one")] }, { steps: [chunk("two")] }] });
    fake.send("first");
    await fake.run();
    fake.append({ thread: fake.thread, type: "msg.system", data: { text: "Files were rewound.", shown: true } });
    fake.append({ thread: fake.thread, type: "msg.system", data: { text: "not shown" } });
    fake.send("second");
    await fake.run();
    const prompts = fake.received().filter((message) => message.method === "session/prompt").map((message) => message.params.prompt);
    expect(prompts).toEqual([
      [{ type: "text", text: "first" }],
      [{ type: "text", text: "Files were rewound." }, { type: "text", text: "second" }],
    ]);
  });

  test("a chat continuing an imported record sends its transcript after the owner's message, on the first turn only", async () => {
    const continues = { record: "rec", through: "m1", how: "whole" as const };
    const fake = chat({ prompts: [{ steps: [chunk("one")] }, { steps: [chunk("two")] }] }, { continues });
    fake.append({ thread: fake.thread, type: "msg.system", data: { text: "TRANSCRIPT" } });
    fake.send("What did we decide?");
    await fake.run();
    fake.send("And then?");
    await fake.run();
    const prompts = fake.received().filter((message) => message.method === "session/prompt").map((message) => message.params.prompt);
    expect(prompts).toEqual([
      [{ type: "text", text: "What did we decide?" }, { type: "text", text: "TRANSCRIPT" }],
      [{ type: "text", text: "And then?" }],
    ]);
  });

  test("a chat on a named agent opens its session there, and a miss is noted in the chat (#142)", async () => {
    const fake = chat({ modes: { currentModeId: "default", availableModes: [] } }, { namedAgent: "Demo Reviewer" });
    fake.profile.namedAgentParams = (named) => ({ _meta: { kiro: { modeId: named } } });
    fake.send("hi");
    await fake.run();
    const created = fake.received().find((message) => message.method === "session/new")!;
    expect(created.params._meta).toEqual({ kiro: { modeId: "Demo Reviewer" } });
    const notes = fake.dataOf("msg.system").map((data) => data.text);
    expect(notes).toContain('Fake agent has no agent named "Demo Reviewer" it could load here, so this chat runs on its default agent.');
  });

  // The fork route stores the transcript up to the fork point as a note (src/http/branches.ts).
  describe("a branch of an agent chat", () => {
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    function root() {
      const id = `t-root-${process.pid}-${++runs}`;
      const add = (type: string, data: unknown) => appendEvent(db, "n", clock, { thread: id, type, data });
      add("thread.created", { title: "Root", model: "fake", effort: "high", system: "", workspace, tools: [], provider: "fake" });
      const said = (text: string, executionId: string) => {
        const asked = add("msg.user", { text, clientId: text });
        const answer = add("msg.assistant", { executionId, provider: "fake", model: "fake", content: [{ type: "text", text: text.toUpperCase() }], stopReason: "end_turn", usage });
        return { asked, answer };
      };
      const first = said("one", "e1");
      add("agent.session", { agent: "fake", sessionId: "parent-session", cwd: workspace });
      const second = said("two", "e2");
      return { id, first, second };
    }
    const carried = (from: string, through: string) => ({ text: "CARRIED", carried: { thread: from, through } });
    const promptsOf = (fake: ReturnType<typeof chat>) => fake.received().filter((message) => message.method === "session/prompt").map((message) => message.params.prompt);

    test("an edit sends its message then the transcript, in a new session, and later turns only what's new", async () => {
      const parent = root();
      const branch = { chat: parent.id, from: parent.id, after: parent.first.answer.id, through: parent.first.answer.id, how: "edit" as const };
      const fake = chat({ prompts: [{ steps: [chunk("edited answer")] }, { steps: [chunk("more")] }] }, { branch });
      fake.append({ thread: fake.thread, type: "msg.system", data: carried(parent.id, parent.first.answer.id) });
      fake.send("two, edited");
      expect(await fake.run()).toMatchObject({ outcome: "done" });
      fake.send("next");
      await fake.run();
      expect(promptsOf(fake)).toEqual([
        [{ type: "text", text: "two, edited" }, { type: "text", text: "CARRIED" }],
        [{ type: "text", text: "next" }],
      ]);
      expect(fake.methods()).toContain("session/new");
      // The transcript carries the earlier turns, so desk doesn't say the agent forgot them.
      expect(fake.dataOf("msg.system")).toEqual([carried(parent.id, parent.first.answer.id)]);
      expect(fake.dataOf("agent.session")).toMatchObject([{ sessionId: "fake-session-1" }]);
    });

    test("a retry sends the message it inherited, then the transcript", async () => {
      const parent = root();
      const branch = { chat: parent.id, from: parent.id, after: parent.second.asked.id, through: parent.second.asked.id, how: "after" as const };
      const fake = chat({ prompts: [{ steps: [chunk("again")] }] }, { branch });
      fake.append({ thread: fake.thread, type: "msg.system", data: carried(parent.id, parent.first.answer.id) });
      expect(await fake.run()).toMatchObject({ outcome: "done" });
      expect(promptsOf(fake)).toEqual([[{ type: "text", text: "two" }, { type: "text", text: "CARRIED" }]]);
    });

    test("a branch of a branch sends only its own transcript, which already holds the first branch's, but a child's carry still goes", async () => {
      const parent = root();
      // B1 edited the root's second message; it is a child of another chat, so it starts with a carry too.
      const b1 = `t-b1-${process.pid}-${++runs}`;
      const add = (type: string, data: unknown) => appendEvent(db, "n", clock, { thread: b1, type, data });
      const point = { chat: parent.id, from: parent.id, after: parent.first.answer.id, through: parent.first.answer.id, how: "edit" as const };
      add("thread.created", { title: "B1", model: "fake", effort: "high", system: "", workspace, tools: [], provider: "fake", branch: point });
      add("msg.system", { text: "CARRY OF ANOTHER CHAT", carried: { thread: "another-chat", through: "x" } });
      add("msg.system", { text: "B1 TRANSCRIPT", carried: { thread: parent.id, through: parent.first.answer.id } });
      add("msg.user", { text: "two, edited", clientId: "b1-1" });
      const answer = add("msg.assistant", { executionId: "b1-e1", provider: "fake", model: "fake", content: [{ type: "text", text: "EDITED" }], stopReason: "end_turn", usage });
      const third = add("msg.user", { text: "three", clientId: "b1-2" });

      // B2 edits B1's "three"; the fork route's note holds B1's whole view up to there.
      const branch = { chat: parent.id, from: b1, after: answer.id, through: third.id, how: "edit" as const };
      const fake = chat({ prompts: [{ steps: [chunk("ok")] }] }, { branch });
      fake.append({ thread: fake.thread, type: "msg.system", data: carried(b1, answer.id) });
      fake.send("three, edited");
      expect(await fake.run()).toMatchObject({ outcome: "done" });
      expect(promptsOf(fake)).toEqual([[{ type: "text", text: "three, edited" }, { type: "text", text: "CARRY OF ANOTHER CHAT" }, { type: "text", text: "CARRIED" }]]);
    });
  });

  test("a permission request starts its call, and a denied one ends once with the agent told reject_once", async () => {
    const fake = chat({ prompts: [{ steps: [
      chunk("Fetching."),
      { permission: { toolCall: { toolCallId: "c1", title: "Fetch x.test", kind: "fetch" }, options: allowOnce } },
      { update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed", rawOutput: "denied" } },
    ] }] });
    fake.send("go");
    const running = fake.run();
    while (fake.dataOf("perm.asked").length === 0) await Bun.sleep(5);
    expect(fake.events().map((event) => event.type).slice(-3)).toEqual(["msg.assistant", "tool.started", "perm.asked"]);
    fake.asks.answer(fake.thread, fake.dataOf("perm.asked")[0].askId, "deny");
    expect(await running).toMatchObject({ outcome: "done" });
    expect(fake.dataOf("tool.ended")).toMatchObject([{ status: "error", output: "The owner denied this." }]);
    expect(fake.received().find((message) => message.method === "permission.answer")!.params).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
  });

  test("Stop answers the open card cancelled, then the agent ends stopped and the text is kept", async () => {
    const fake = chat({ cancelDelayMs: 50, prompts: [{ steps: [
      chunk("Working on it. "),
      { permission: { toolCall: { toolCallId: "c1", title: "Fetch x.test", kind: "fetch" }, options: allowOnce } },
      { sleep: 30000 },
    ] }] });
    fake.send("go");
    const live = fake.reply();
    const running = fake.run(live);
    while (fake.dataOf("perm.asked").length === 0) await Bun.sleep(5);
    live.stopped = true;
    live.controller.abort();
    expect(await running).toMatchObject({ outcome: "stopped" });
    expect(fake.methods().slice(-2)).toEqual(["permission.answer", "session/cancel"]);
    expect(fake.dataOf("msg.assistant")).toMatchObject([{ content: [{ type: "text", text: "Working on it. " }], stopReason: null }]);
  });

  test("each way a prompt ends", async () => {
    const fake = chat({ prompts: [
      { steps: [chunk("a")], stopReason: "max_tokens" },
      { steps: [chunk("b")], stopReason: "cancelled" },
      { steps: [{ error: { code: -32603, message: `boom ${"x".repeat(600)}` } }] },
      { steps: [chunk("c")], stopReason: "refusal" },
    ] });
    const ends = [];
    for (const text of ["1", "2", "3", "4"]) {
      fake.send(text);
      ends.push(await fake.run());
    }
    expect(ends.map(({ outcome, error }) => ({ outcome, error: error?.slice(0, 40) }))).toEqual([
      { outcome: "done", error: "Fake agent stopped: it hit its token lim" },
      { outcome: "failed", error: "Fake agent cancelled the turn" },
      { outcome: "failed", error: `Fake agent: boom ${"x".repeat(23)}` },
      { outcome: "done", error: "Fake agent stopped: it refused" },
    ]);
    expect(ends[2]!.error).toHaveLength(500);
    // The failure before any text wrote no reply.
    expect(fake.dataOf("msg.assistant").map((data) => data.content[0].text)).toEqual(["a", "b", "c"]);
  });

  test("a crash before any text writes no reply and says why; a sign-out says how to sign in", async () => {
    const crash = chat({ prompts: [{ steps: [{ stderr: "panic: down" }, { crash: 1 }] }] });
    crash.send("go");
    await expect(crash.run()).rejects.toThrow("Fake agent exited (code 1): panic: down");
    expect(crash.dataOf("msg.assistant")).toEqual([]);
    const signedOut = chat({ authStatus: "unauthenticated" });
    signedOut.send("go");
    await expect(signedOut.run()).rejects.toThrow("Fake agent isn't signed in. Run `fake login` in a terminal, then send again.");
  });

  test("a call the agent never finishes is ended when the turn ends cleanly", async () => {
    const fake = chat({ prompts: [{ steps: [{ update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Think", kind: "think" } }] }] });
    fake.send("go");
    await fake.run();
    expect(fake.dataOf("tool.ended")).toMatchObject([{ status: "error", output: "Fake agent didn't say how this ended." }]);
  });

  test("an agent's call ids are desk's only within their execution", async () => {
    const call = { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Read", kind: "read", status: "completed" } };
    const fake = chat({ prompts: [{ steps: [call] }] });
    for (const text of ["1", "2"]) {
      fake.send(text);
      await fake.run();
    }
    const ids = fake.dataOf("tool.ended").map((data) => data.callId);
    expect(new Set(ids).size).toBe(2);
  });
});

describe.skipIf(noSandbox)("an agent chat's model choice", () => {
  const modelOption = { id: "model", name: "Model", category: "model", type: "select", currentValue: "auto", options: [{ value: "auto", name: "Auto" }, { value: "opus", name: "Opus" }] };

  test("the agent's choices are recorded when they change, and the owner's pick reaches the agent", async () => {
    const turn = chat({ configOptions: [modelOption] });
    turn.send("one");
    await turn.run();
    turn.turns.stopAll();
    turn.send("two");
    await turn.run();
    expect(turn.dataOf("agent.options")).toEqual([{ agent: "fake", options: [{ id: "model", name: "Model", category: "model", current: "auto", values: [{ value: "auto", name: "Auto" }, { value: "opus", name: "Opus" }] }] }]);
    turn.append({ thread: turn.thread, type: "agent.option_set", data: { configId: "model", value: "opus" } });
    turn.send("three");
    await turn.run();
    expect(turn.received().filter((message) => message.method === "session/set_config_option").map((message) => message.params.value)).toEqual(["opus"]);
  });

  test("a pick between turns reaches the running agent at once, and the options it brings are recorded", async () => {
    const effort = { id: "effortLevel", name: "Effort", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "high" }, { value: "medium" }] };
    const turn = chat({ configOptions: [modelOption], optionsAfter: { "model=opus": [{ ...modelOption, currentValue: "opus" }, effort] } });
    turn.send("one");
    await turn.run();
    turn.append({ thread: turn.thread, type: "agent.option_set", data: { configId: "model", value: "opus" } });
    await turn.turns.configure(turn.thread);
    expect(turn.dataOf("agent.options").at(-1).options.map((option: { id: string }) => option.id)).toEqual(["model", "effortLevel"]);
  });
});
