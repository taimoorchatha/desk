import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentProfile } from "../../src/agents/profile.ts";
import { createAgentSessions, type ChatOnAgent } from "../../src/agents/sessions.ts";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

// The fake agent runs as a real child inside desk's sandbox. Its script and
// log live in the chat's temp folder, which the sandbox lets it reach from
// any workspace the chat moves to.
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-agent-sessions-")));
const home = join(base, "home");
const ws = join(home, "ws");
const ws2 = join(home, "ws2");
const savedHome = process.env.HOME;
const found = { program: process.execPath, folders: [dirname(process.execPath)] };
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const temps: string[] = [];
const sessions = createAgentSessions();
let runs = 0;

beforeAll(() => {
  mkdirSync(ws, { recursive: true });
  mkdirSync(ws2);
  process.env.HOME = home;
});

afterEach(() => sessions.stopAll());

afterAll(() => {
  process.env.HOME = savedHome;
  for (const folder of [base, ...temps]) rmSync(folder, { recursive: true, force: true });
});

function fakeChat(script: object, profileChanges: Partial<AgentProfile> = {}) {
  const thread = `t-sessions-${process.pid}-${++runs}`;
  const temp = threadTempDir(thread);
  temps.push(temp);
  const scriptPath = join(temp, "script.json");
  const logPath = join(temp, "log.jsonl");
  writeFileSync(scriptPath, JSON.stringify(script));
  const profile: AgentProfile = {
    id: "fake",
    name: "Fake agent",
    program: ["bun"],
    argv: (program) => [program.program, join(import.meta.dir, "fake-agent.ts")],
    env: () => ({ FAKE_ACP_SCRIPT: scriptPath, FAKE_ACP_LOG: logPath }),
    readable: [],
    writable: [],
    commandOf: () => undefined,
    version: (program) => [program.program, "--version"],
    status: (program) => [program.program, "status"],
    signIn: "Run `fake login` in a terminal.",
    ...profileChanges,
  };
  const chat: ChatOnAgent = { thread, workspace: ws, profile, found, hadTurns: false };
  const received = (): { method: string; params: any }[] => {
    if (!existsSync(logPath)) return [];
    return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };
  const methods = () => received().map((message) => message.method);
  return { chat, received, methods, scriptPath };
}

// The session as data, without its prompt function.
const open = (chat: ChatOnAgent) => sessions.run(chat, async ({ prompt, options, ...opened }) => opened);
const optionsOf = (chat: ChatOnAgent) => sessions.run(chat, async (session) => session.options());

describe.skipIf(noSandbox)("an agent chat's sessions", () => {
  test("the first turn initializes with no fs or terminal, then opens a new session in the chat's folder", async () => {
    const fake = fakeChat({});
    expect(await open(fake.chat)).toEqual({ sessionId: "fake-session-1", isNew: true });
    const [initialize, , created] = fake.received();
    expect(initialize!.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "desk" },
    });
    expect(created).toEqual({ method: "session/new", params: { cwd: ws, mcpServers: [] } });
  });

  test("a later turn reuses the process and its session", async () => {
    const fake = fakeChat({});
    await open(fake.chat);
    expect(await open(fake.chat)).toEqual({ sessionId: "fake-session-1", isNew: false });
    expect(fake.methods().filter((method) => method === "initialize")).toHaveLength(1);
  });

  test("a move to another folder stops the old process and starts one there", async () => {
    const fake = fakeChat({});
    await open(fake.chat);
    await open({ ...fake.chat, workspace: ws2 });
    expect(fake.methods().filter((method) => method === "initialize")).toHaveLength(2);
    expect(fake.received().at(-1)).toEqual({ method: "session/new", params: { cwd: ws2, mcpServers: [] } });
  });

  test("an agent on another protocol version is closed", async () => {
    const fake = fakeChat({ protocolVersion: 2 });
    await expect(open(fake.chat)).rejects.toThrow("Fake agent speaks ACP version 2, and desk speaks version 1.");
  });

  test("an agent's version reaches the turn's error cut short", async () => {
    const fake = fakeChat({ protocolVersion: "9".repeat(1_000_000) });
    await expect(open(fake.chat)).rejects.toThrow(`Fake agent speaks ACP version ${"9".repeat(20)}, and desk speaks version 1.`);
  });

  test("a session id too long to record in the chat's log is refused", async () => {
    const fake = fakeChat({ sessionId: "s".repeat(1_000_000) });
    await expect(open(fake.chat)).rejects.toThrow(/^Fake agent gave no usable session id\.$/);
    expect(await open(fakeChat({ sessionId: "s".repeat(200) }).chat)).toMatchObject({ isNew: true });
  });

  test("signed out: the turn ends with the sign-in words, and desk never calls authenticate", async () => {
    const fake = fakeChat({ authStatus: "unauthenticated" });
    await expect(open(fake.chat)).rejects.toThrow("Fake agent isn't signed in. Run `fake login` in a terminal, then send again.");
    expect(fake.methods()).toEqual(["initialize", "auth/status"]);
  });

  test("-32000 on session/new reads as signed out too", async () => {
    const fake = fakeChat({ newSessionError: { code: -32000, message: "Authentication required" } });
    await expect(open(fake.chat)).rejects.toThrow("Fake agent isn't signed in.");
  });

  test("Stop while the session opens kills an agent that never answers, and the turn ends stopped", async () => {
    for (const hangOn of ["initialize", "session/new"]) {
      const fake = fakeChat({ hangOn });
      const stopper = new AbortController();
      setTimeout(() => stopper.abort(), 300);
      const startedAt = Date.now();
      await expect(sessions.run(fake.chat, async () => {}, { signal: stopper.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(Date.now() - startedAt).toBeLessThan(2000); // the stop grace is 3 s
    }
  });

  test("a turn already stopped doesn't wait on its agent", async () => {
    const fake = fakeChat({ hangOn: "initialize" });
    const stopper = new AbortController();
    stopper.abort();
    await expect(sessions.run(fake.chat, async () => {}, { signal: stopper.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  test("an agent that exits while opening says why", async () => {
    const fake = fakeChat({});
    rmSync(fake.scriptPath);
    await expect(open(fake.chat)).rejects.toThrow(/^Fake agent exited \(code 1\)/);
  });
});

describe.skipIf(noSandbox)("reopening an agent chat's session", () => {
  const replay = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "earlier" } };
  const saved = { saved: { sessionId: "old-1" }, hadTurns: true };

  test("resume is preferred over load, and replays nothing", async () => {
    const fake = fakeChat({ capabilities: { loadSession: true, resume: true }, savedSessions: { "old-1": [replay] } });
    expect(await open({ ...fake.chat, ...saved })).toEqual({ sessionId: "old-1", isNew: false });
    expect(fake.methods()).toEqual(["initialize", "auth/status", "session/resume"]);
    expect(fake.received().at(-1)!.params).toEqual({ sessionId: "old-1", cwd: ws, mcpServers: [] });
  });

  test("load is used without resume, after the profile's lease hook", async () => {
    const seenBeforeLoad: string[][] = [];
    const fake = fakeChat({ capabilities: { loadSession: true }, savedSessions: { "old-1": [replay] } }, {
      beforeLoad: (sessionId) => seenBeforeLoad.push([sessionId, ...fake.methods()]),
    });
    expect(await open({ ...fake.chat, ...saved })).toEqual({ sessionId: "old-1", isNew: false });
    expect(seenBeforeLoad).toEqual([["old-1", "initialize", "auth/status"]]);
    expect(fake.methods().at(-1)).toBe("session/load");
  });

  test("after a move, the session is loaded with the new folder", async () => {
    const fake = fakeChat({ capabilities: { loadSession: true }, savedSessions: { "fake-session-1": [] } });
    await open(fake.chat);
    await open({ ...fake.chat, workspace: ws2, saved: { sessionId: "fake-session-1" }, hadTurns: true });
    expect(fake.received().at(-1)).toEqual({ method: "session/load", params: { sessionId: "fake-session-1", cwd: ws2, mcpServers: [] } });
  });

  test("a failed load falls back to a new session, with a note for the chat", async () => {
    const fake = fakeChat({ capabilities: { loadSession: true } });
    expect(await open({ ...fake.chat, ...saved })).toEqual({
      sessionId: "fake-session-1",
      isNew: true,
      note: "Fake agent started a new session, so it doesn't remember this chat's earlier turns.",
    });
    expect(fake.methods().slice(-2)).toEqual(["session/load", "session/new"]);
  });

  test("an agent that can't reopen gets a new session", async () => {
    const fake = fakeChat({ savedSessions: { "old-1": [replay] } });
    expect((await open({ ...fake.chat, ...saved })).isNew).toBe(true);
    expect(fake.methods()).not.toContain("session/load");
  });

  test("the profile's asking mode is set once, as a mode or as a config option", async () => {
    const asMode = fakeChat({}, { askingMode: { modeId: "ask" } });
    await open(asMode.chat);
    await open(asMode.chat);
    expect(asMode.received().filter((message) => message.method === "session/set_mode")).toEqual([
      { method: "session/set_mode", params: { sessionId: "fake-session-1", modeId: "ask" } },
    ]);
    const asOption = fakeChat({}, { askingMode: { configId: "mode", modeId: "ask" } });
    await open(asOption.chat);
    expect(asOption.received().at(-1)).toEqual({
      method: "session/set_config_option",
      params: { sessionId: "fake-session-1", configId: "mode", value: "ask" },
    });
  });
});

// Made-up names. Kiro's form, as src/agents/profiles/kiro.ts sends it.
describe.skipIf(noSandbox)("a chat on one of the agent's named agents (#142)", () => {
  const kiroForm = { namedAgentParams: (named: string) => ({ _meta: { kiro: { modeId: named } } }) };
  const newSession = (fake: ReturnType<typeof fakeChat>) => fake.received().find((message) => message.method === "session/new")!;

  test("a new session starts on it, through the profile's session/new fields", async () => {
    const fake = fakeChat({ modes: { currentModeId: "Demo Reviewer", availableModes: [] } }, kiroForm);
    expect(await open({ ...fake.chat, namedAgent: "Demo Reviewer" })).toEqual({ sessionId: "fake-session-1", isNew: true });
    expect(newSession(fake).params).toEqual({ cwd: ws, mcpServers: [], _meta: { kiro: { modeId: "Demo Reviewer" } } });
  });

  test("an agent that can't pick one, or a chat without one, sends no extra fields", async () => {
    const cantPick = fakeChat({});
    await open({ ...cantPick.chat, namedAgent: "Demo Reviewer" });
    expect(newSession(cantPick).params).toEqual({ cwd: ws, mcpServers: [] });
    const none = fakeChat({}, kiroForm);
    await open(none.chat);
    expect(newSession(none).params).toEqual({ cwd: ws, mcpServers: [] });
  });

  test("a reopened session keeps its agent and is sent no pick", async () => {
    const fake = fakeChat({ capabilities: { resume: true }, savedSessions: { "old-1": [] } }, kiroForm);
    await open({ ...fake.chat, namedAgent: "Demo Reviewer", saved: { sessionId: "old-1" }, hadTurns: true });
    expect(fake.received().at(-1)).toEqual({ method: "session/resume", params: { sessionId: "old-1", cwd: ws, mcpServers: [] } });
  });

  test("an agent that goes on on another mode is said to run on its default agent", async () => {
    const fake = fakeChat({ modes: { currentModeId: "default", availableModes: [] } }, kiroForm);
    expect((await open({ ...fake.chat, namedAgent: "Demo Reviewer" })).note).toBe(
      'Fake agent has no agent named "Demo Reviewer" it could load here, so this chat runs on its default agent.',
    );
  });
});

const modelOption = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "auto",
  options: [{ value: "auto", name: "Auto" }, { value: "opus", name: "Opus" }],
};

describe.skipIf(noSandbox)("an agent chat's model and thinking-level choices", () => {
  const promptOnce = (chat: ChatOnAgent) => sessions.run(chat, (session) => session.prompt([{ type: "text", text: "hi" }], { onUpdate() {}, async onPermission() { return {}; } }));
  const setCalls = (fake: ReturnType<typeof fakeChat>) => fake.received().filter((message) => message.method === "session/set_config_option");

  test("the session reports the agent's model option, and leaves out its other options", async () => {
    const fake = fakeChat({ configOptions: [modelOption, { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "a", options: [{ value: "a" }] }] });
    expect(await optionsOf(fake.chat)).toEqual([{ id: "model", name: "Model", category: "model", current: "auto", values: [{ value: "auto", name: "Auto" }, { value: "opus", name: "Opus" }] }]);
  });

  test("a pick is sent once before the prompt, and a pick the agent already has is not sent", async () => {
    const fake = fakeChat({ configOptions: [modelOption] });
    const chat = { ...fake.chat, picks: { model: "opus" } };
    await promptOnce(chat);
    await promptOnce(chat);
    expect(setCalls(fake)).toEqual([{ method: "session/set_config_option", params: { sessionId: "fake-session-1", configId: "model", value: "opus" } }]);
    expect(fake.methods().indexOf("session/set_config_option")).toBeLessThan(fake.methods().indexOf("session/prompt"));
    const same = fakeChat({ configOptions: [modelOption] });
    await promptOnce({ ...same.chat, picks: { model: "auto" } });
    expect(setCalls(same)).toEqual([]);
  });

  const effort = { id: "effortLevel", name: "Effort", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] };
  const onOpus = [{ ...modelOption, currentValue: "opus" }, effort];

  test("a pick sent between turns comes back with the options the new model brings", async () => {
    const fake = fakeChat({ configOptions: [modelOption], optionsAfter: { "model=opus": onOpus } });
    await open(fake.chat);
    expect(await sessions.configure(fake.chat.thread, { model: "opus" })).toMatchObject([{ id: "model", current: "opus" }, { id: "effortLevel", current: "medium" }]);
    await promptOnce({ ...fake.chat, picks: { model: "opus" } });
    expect(setCalls(fake).map((call) => call.params.value)).toEqual(["opus"]);
    expect(await sessions.configure("t-no-such-chat", { model: "opus" })).toBeUndefined();
  });

  test("the model is set before its effort, and an effort the model doesn't offer waits instead of failing", async () => {
    const fake = fakeChat({ configOptions: [modelOption], optionsAfter: { "model=opus": onOpus } });
    await promptOnce({ ...fake.chat, picks: { effortLevel: "high", model: "opus" } });
    expect(setCalls(fake).map((call) => `${call.params.configId}=${call.params.value}`)).toEqual(["model=opus", "effortLevel=high"]);
    const without = fakeChat({ configOptions: [modelOption] });
    await promptOnce({ ...without.chat, picks: { effortLevel: "high" } });
    expect(setCalls(without)).toEqual([]);
    expect(without.methods()).toContain("session/prompt");
  });

  test("a config_option_update during a turn becomes what the agent offers", async () => {
    const update = { sessionUpdate: "config_option_update", configOptions: onOpus };
    const fake = fakeChat({ configOptions: [modelOption], prompts: [{ steps: [{ update }] }] });
    const options = await sessions.run(fake.chat, async (session) => {
      await session.prompt([{ type: "text", text: "hi" }], { onUpdate() {}, async onPermission() { return {}; } });
      return session.options();
    });
    expect(options?.map((option) => option.id)).toEqual(["model", "effortLevel"]);
  });

  test("a pick the agent refuses fails the turn with the owner's next step", async () => {
    const fake = fakeChat({ configOptions: [modelOption], refuseConfig: "model" });
    const turn = promptOnce({ ...fake.chat, picks: { model: "opus" } });
    expect(turn).rejects.toThrow("Fake agent wouldn't switch model to opus: Invalid value. Pick another in the composer.");
    await turn.catch(() => {});
    expect(fake.methods()).not.toContain("session/prompt");
  });
});

describe.skipIf(noSandbox)("a turn on an agent chat's session", () => {
  const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const permission = {
    toolCall: { toolCallId: "c1", title: "Run the tests", kind: "execute" },
    options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
  };
  const blocks = [{ type: "text", text: "hello" }];
  const noCard = { onUpdate: () => {}, onPermission: () => new Promise<unknown>(() => {}) };

  test("the turn gets its updates and permission requests, and the prompt's stop reason", async () => {
    const fake = fakeChat({ prompts: [{ steps: [{ update: chunk("hi") }, { permission }], stopReason: "max_tokens" }] });
    const updates: unknown[] = [];
    const allow = { outcome: { outcome: "selected", optionId: "allow" } };
    const handlers = { onUpdate: (update: unknown) => updates.push(update), onPermission: async () => allow };
    expect(await sessions.run(fake.chat, (session) => session.prompt(blocks, handlers))).toEqual({ stopReason: "max_tokens" });
    expect(updates).toEqual([chunk("hi")]);
    expect(fake.received().find((message) => message.method === "session/prompt")!.params).toEqual({ sessionId: "fake-session-1", prompt: blocks });
    expect(fake.received().at(-1)).toEqual({ method: "permission.answer", params: allow });
  });

  test("a load's replay reaches no turn", async () => {
    const fake = fakeChat({ capabilities: { loadSession: true }, savedSessions: { "old-1": [chunk("earlier")] } });
    const updates: unknown[] = [];
    const handlers = { ...noCard, onUpdate: (update: unknown) => updates.push(update) };
    await sessions.run({ ...fake.chat, saved: { sessionId: "old-1" }, hadTurns: true }, (session) => session.prompt(blocks, handlers));
    expect(updates).toEqual([chunk("ok")]);
  });

  test("Stop answers an open permission request cancelled, then sends session/cancel", async () => {
    const fake = fakeChat({ cancelDelayMs: 50, prompts: [{ steps: [{ permission }, { sleep: 30000 }] }] });
    const stopper = new AbortController();
    const handlers = { ...noCard, onPermission: () => (setTimeout(() => stopper.abort(), 10), new Promise<unknown>(() => {})) };
    const ended = await sessions.run(fake.chat, (session) => session.prompt(blocks, handlers, stopper.signal));
    expect(ended).toEqual({ stopReason: "cancelled" });
    expect(fake.methods().slice(-3)).toEqual(["session/prompt", "permission.answer", "session/cancel"]);
    expect(fake.received().at(-2)!.params).toEqual({ outcome: { outcome: "cancelled" } });
  });

  test("an agent that doesn't end the prompt within the stop grace is killed", async () => {
    const fake = fakeChat({ cancelDelayMs: 30000, prompts: [{ steps: [{ update: chunk("hi") }, { sleep: 30000 }] }] });
    const stopper = new AbortController();
    const handlers = { ...noCard, onUpdate: () => stopper.abort() };
    const ended = await sessions.run(fake.chat, (session) => session.prompt(blocks, handlers, stopper.signal));
    expect(ended).toEqual({ stopReason: "cancelled" });
    await open(fake.chat);
    expect(fake.methods().filter((method) => method === "initialize")).toHaveLength(2);
  }, 15_000);

  test("a crash mid-turn says why, and the next turn starts a new process", async () => {
    const fake = fakeChat({ prompts: [{ steps: [{ update: chunk("hi") }, { stderr: "panic: down" }, { crash: 1 }] }] });
    const crashed = sessions.run(fake.chat, (session) => session.prompt(blocks, noCard));
    await expect(crashed).rejects.toThrow("Fake agent exited (code 1): panic: down");
    expect(await open(fake.chat)).toEqual({ sessionId: "fake-session-1", isNew: true });
  });

  test("the agent's errors reach the turn, and -32000 reads as signed out", async () => {
    const fail = (code: number) => ({ steps: [{ error: { code, message: "boom" } }] });
    const fake = fakeChat({ prompts: [fail(-32603), fail(-32000)] });
    const turn = () => sessions.run(fake.chat, (session) => session.prompt(blocks, noCard));
    await expect(turn()).rejects.toMatchObject({ code: -32603, message: "boom" });
    await expect(turn()).rejects.toThrow("Fake agent isn't signed in. Run `fake login` in a terminal, then send again.");
  });
});

describe.skipIf(noSandbox)("idle stop and the cap on live agent processes", () => {
  const starts = (fake: ReturnType<typeof fakeChat>) => fake.methods().filter((method) => method === "initialize").length;
  const created: ReturnType<typeof createAgentSessions>[] = [];
  const limited = (limits: { maxLive?: number; idleMinutes?: number }) => {
    const limitedSessions = createAgentSessions(limits);
    created.push(limitedSessions);
    return (chat: ChatOnAgent, turn = async () => {}, waiting = {}) => limitedSessions.run(chat, turn, waiting);
  };
  afterEach(() => created.splice(0).forEach((each) => each.stopAll()));

  test("a process idle for idleMinutes is stopped, and the next turn starts another", async () => {
    const run = limited({ idleMinutes: 0.002 }); // 120 ms
    const fake = fakeChat({});
    await run(fake.chat, () => Bun.sleep(300)); // a turn longer than that keeps its process
    await run(fake.chat);
    expect(starts(fake)).toBe(1);
    await Bun.sleep(400);
    await run(fake.chat);
    expect(starts(fake)).toBe(2);
  });

  test("a new process first stops the idle one used longest ago", async () => {
    const run = limited({ maxLive: 2 });
    const [a, b, c] = [fakeChat({}), fakeChat({}), fakeChat({})];
    await run(a!.chat);
    await run(b!.chat);
    await run(a!.chat);
    await run(c!.chat);
    await run(a!.chat);
    expect([starts(a!), starts(c!)]).toEqual([1, 1]);
    await run(b!.chat);
    expect(starts(b!)).toBe(2);
  });

  test("a chat mid-turn is never stopped: the new turn waits until it ends", async () => {
    const run = limited({ maxLive: 1 });
    const [a, b] = [fakeChat({}), fakeChat({})];
    let endTurn = () => {};
    const busy = run(a.chat, () => new Promise<void>((resolve) => (endTurn = resolve)));
    await Bun.sleep(300); // a's process is open and mid-turn
    const statuses: string[] = [];
    const waiter = run(b.chat, async () => {}, { onWaiting: (status: string) => statuses.push(status) });
    await Bun.sleep(100);
    expect(statuses).toEqual(["Waiting: 1 agent chat is running"]);
    expect(starts(b)).toBe(0);
    endTurn();
    await Promise.all([busy, waiter]);
    expect(starts(b)).toBe(1);
  });

  test("two turns woken together can't both take the one free place", async () => {
    const run = limited({ maxLive: 1 });
    const [a, b, c] = [fakeChat({}), fakeChat({}), fakeChat({})];
    const ends: (() => void)[] = [];
    const held = () => new Promise<void>((resolve) => ends.push(resolve));
    const turns = [run(a.chat, held)];
    await Bun.sleep(300);
    turns.push(run(b.chat, held), run(c.chat, held));
    await Bun.sleep(100);
    ends.shift()!();
    await Bun.sleep(400);
    expect(starts(b) + starts(c)).toBe(1);
    ends.shift()!();
    await Bun.sleep(400);
    ends.shift()!();
    await Promise.all(turns);
    expect(starts(b) + starts(c)).toBe(2);
  });

  test("Stop ends the wait", async () => {
    const run = limited({ maxLive: 1 });
    const [a, b] = [fakeChat({}), fakeChat({})];
    let endTurn = () => {};
    const busy = run(a.chat, () => new Promise<void>((resolve) => (endTurn = resolve)));
    await Bun.sleep(300);
    const stopper = new AbortController();
    const waiter = run(b.chat, async () => {}, { signal: stopper.signal });
    stopper.abort();
    await expect(waiter).rejects.toMatchObject({ name: "AbortError" });
    endTurn();
    await busy;
    expect(starts(b)).toBe(0);
  });
});
