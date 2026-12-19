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

const open = (chat: ChatOnAgent) => sessions.run(chat, async (session) => session);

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

  test("signed out: the turn ends with the sign-in words, and desk never calls authenticate", async () => {
    const fake = fakeChat({ authStatus: "unauthenticated" });
    await expect(open(fake.chat)).rejects.toThrow("Fake agent isn't signed in. Run `fake login` in a terminal, then send again.");
    expect(fake.methods()).toEqual(["initialize", "auth/status"]);
  });

  test("-32000 on session/new reads as signed out too", async () => {
    const fake = fakeChat({ newSessionError: { code: -32000, message: "Authentication required" } });
    await expect(open(fake.chat)).rejects.toThrow("Fake agent isn't signed in.");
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
