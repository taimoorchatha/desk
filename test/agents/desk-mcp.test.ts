// desk's own MCP server for an agent session (issue #115): what session/new
// gives the agent, the MCP it speaks, and where its calls go. The fake agent
// runs as a real child inside desk's sandbox and starts the server from
// mcpServers, as an agent does.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import packageJson from "../../package.json";
import { createAcpClient } from "../../src/agents/acp/client.ts";
import * as deskMcp from "../../src/agents/desk-mcp.ts";
import { type McpTool, startDeskMcp, textResult } from "../../src/agents/desk-mcp.ts";
import { type ChatOnAgent, createAgentSessions, type TurnHandlers } from "../../src/agents/sessions.ts";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";
import { fakeAgent, fakeFound } from "./fake-profile.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-mcp-")));
const home = join(base, "home");
const ws = join(home, "ws");
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const temps: string[] = [];
const sessions = createAgentSessions();
const listChats: McpTool = { name: "list_chats", description: "List chats", inputSchema: { type: "object", properties: { query: { type: "string" } } } };
const callList = (args: object) => ({ mcp: { method: "tools/call", params: { name: "list_chats", arguments: args } } });
let runs = 0;

beforeAll(() => {
  mkdirSync(ws, { recursive: true });
  process.env.HOME = home;
});
afterEach(() => sessions.stopAll());
afterAll(() => {
  process.env.HOME = savedHome;
  for (const folder of [base, ...temps]) {
    chmodSync(folder, 0o700);
    rmSync(folder, { recursive: true, force: true });
  }
});

function agentChat(script: object, deskTools: McpTool[] = [listChats]) {
  const thread = `t-desk-mcp-${process.pid}-${++runs}`;
  const fake = fakeAgent(thread, script);
  temps.push(fake.temp);
  const chat: ChatOnAgent = { thread, workspace: ws, profile: fake.profile, found: fakeFound, hadTurns: false, deskTools };
  const logged = (method: string) => fake.received().filter((message) => message.method === method).map((message) => message.params);
  const answers = (method: string) => logged("mcp.answer").filter((answer) => answer.method === method);
  const fifos = () => readdirSync(fake.temp).filter((name) => name.startsWith("desk-mcp-"));
  return { ...fake, chat, logged, answers, fifos };
}

// One prompt, whose turn takes the agent's calls of desk's tools.
function turn(chat: ChatOnAgent, onDeskTool?: TurnHandlers["onDeskTool"]) {
  const handlers: TurnHandlers = { onUpdate() {}, onPermission: async () => ({}), onDeskTool };
  return sessions.run(chat, (session) => session.prompt([{ type: "text", text: "go" }], handlers));
}

async function until(check: () => boolean) {
  while (!check()) await Bun.sleep(5);
}

describe.skipIf(noSandbox)("desk's MCP server for an agent session", () => {
  test("session/new gives the agent a command to start, talking through FIFOs only the chat's sandbox reaches", async () => {
    const fake = agentChat({});
    await turn(fake.chat);
    const [created] = fake.logged("session/new");
    expect(created.mcpServers).toHaveLength(1);
    const [server] = created.mcpServers;
    expect(server).toMatchObject({ name: "desk", command: "/bin/sh", env: [{ name: "PATH", value: "/usr/bin:/bin" }] });
    // A stdio server: no url, so nothing listens.
    expect(Object.keys(server).sort()).toEqual(["args", "command", "env", "name"]);
    const fifos = server.args.slice(3);
    for (const path of fifos) {
      expect(dirname(path)).toBe(fake.temp);
      expect(lstatSync(path).isFIFO()).toBe(true);
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
    }
  });

  test("a reloaded session gets desk's server again, and a chat without desk's tools gets none", async () => {
    const fake = agentChat({ capabilities: { loadSession: true }, savedSessions: { "old-1": [] } });
    await turn({ ...fake.chat, saved: { sessionId: "old-1" } });
    const [loaded] = fake.logged("session/load");
    expect(loaded).toMatchObject({ sessionId: "old-1", cwd: ws, mcpServers: [{ name: "desk", command: "/bin/sh" }] });
    const without = agentChat({}, []);
    await turn(without.chat);
    expect(without.logged("session/new")).toEqual([{ cwd: ws, mcpServers: [] }]);
    expect(without.fifos()).toEqual([]);
  });

  test("the agent lists the chat's tools, and its call reaches the turn, whose answer goes back", async () => {
    const fake = agentChat({ prompts: [{ steps: [{ mcp: { method: "tools/list" } }, callList({ query: "x" }), { mcp: { method: "ping" } }] }] });
    const calls: unknown[] = [];
    await turn(fake.chat, async (name, input) => (calls.push({ name, input }), textResult("Two chats.", false)));
    expect(fake.logged("mcp.initialize")).toEqual([
      { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "desk", version: packageJson.version }, instructions: expect.stringContaining("Each call runs as this chat") },
    ]);
    expect(fake.answers("tools/list")).toEqual([{ method: "tools/list", result: { tools: [listChats] } }]);
    expect(calls).toEqual([{ name: "list_chats", input: { query: "x" } }]);
    expect(fake.answers("tools/call")).toEqual([{ method: "tools/call", result: { content: [{ type: "text", text: "Two chats." }], isError: false } }]);
    expect(fake.answers("ping")).toEqual([{ method: "ping", result: {} }]);
  });

  test("the server speaks the client's MCP version when it can, and its newest otherwise", async () => {
    const older = agentChat({ mcpProtocolVersion: "2024-11-05", prompts: [{ steps: [{ mcp: { method: "ping" } }] }] });
    await turn(older.chat);
    expect(older.logged("mcp.initialize")[0].protocolVersion).toBe("2024-11-05");
    const unknown = agentChat({ mcpProtocolVersion: "2099-01-01", prompts: [{ steps: [{ mcp: { method: "ping" } }] }] });
    await turn(unknown.chat);
    expect(unknown.logged("mcp.initialize")[0].protocolVersion).toBe("2025-11-25");
  });

  test("a tool desk didn't list, any other method and an input too big to keep run nothing", async () => {
    const fake = agentChat({ prompts: [{ steps: [
      { mcp: { method: "tools/call", params: { name: "run_command", arguments: { command: "rm -rf ~" } } } },
      { mcp: { method: "server/discover" } },
      { mcp: { method: "resources/list" } },
      callList({ query: "x".repeat(1_000_001) }),
    ] }] });
    const calls: unknown[] = [];
    await turn(fake.chat, async (name) => (calls.push(name), textResult("ran", false)));
    expect(calls).toEqual([]);
    const errors = fake.logged("mcp.answer").map((answer) => answer.error ?? answer.result);
    expect(errors).toEqual([
      { code: -32602, message: "Unknown tool: run_command" },
      { code: -32601, message: "Method not found: server/discover" },
      { code: -32601, message: "Method not found: resources/list" },
      { content: [{ type: "text", text: "desk ran nothing: the input is over 1000000 characters." }], isError: true },
    ]);
  });

  test("a call that comes between turns runs nothing", async () => {
    const fake = agentChat({ prompts: [{ steps: [{ mcp: { method: "tools/list" } }, { ...callList({}), afterMs: 300 }] }] });
    const calls: unknown[] = [];
    await turn(fake.chat, async (name) => (calls.push(name), textResult("ran", false)));
    await until(() => fake.answers("tools/call").length > 0);
    expect(calls).toEqual([]);
    expect(fake.answers("tools/call")).toEqual([{ method: "tools/call", result: { content: [{ type: "text", text: "This chat isn't answering a message now, so desk ran nothing." }], isError: true } }]);
  });

  test("the same tools keep the agent's process; other tools, or none, start a new one", async () => {
    const fake = agentChat({});
    const initializes = () => fake.logged("initialize").length;
    await turn(fake.chat);
    await turn(fake.chat);
    expect(initializes()).toBe(1);
    await turn({ ...fake.chat, deskTools: [] });
    expect(initializes()).toBe(2);
    expect(fake.logged("session/new").at(-1)).toEqual({ cwd: ws, mcpServers: [] });
  });

  test("desk's server stops with the agent's process, its FIFOs removed, whether stopped or crashed", async () => {
    const stopped = agentChat({});
    await turn(stopped.chat);
    expect(stopped.fifos()).toHaveLength(2);
    sessions.stopAll();
    expect(stopped.fifos()).toEqual([]);

    const crashed = agentChat({ prompts: [{ steps: [{ crash: 1 }] }] });
    await expect(turn(crashed.chat)).rejects.toThrow("Fake agent exited (code 1)");
    await until(() => crashed.fifos().length === 0);
  });

  test("a server that can't start fails the turn, naming the switch that goes on without it", async () => {
    const fake = agentChat({});
    const failing = spyOn(deskMcp, "startDeskMcp").mockRejectedValue(new Error("it didn't start in time"));
    try {
      const why = `desk's chat tools couldn't start for Fake agent: it didn't start in time. To go on without them, turn off "Give Fake agent desk's chat tools" in Settings, Agents.`;
      await expect(turn(fake.chat)).rejects.toThrow(why);
      expect(fake.logged("session/new")).toEqual([]);
    } finally {
      failing.mockRestore();
    }
    // A relay that can't make its FIFOs says why.
    const thread = `t-desk-mcp-locked-${process.pid}`;
    const locked = threadTempDir(thread);
    temps.push(locked);
    chmodSync(locked, 0o500);
    await expect(startDeskMcp({ thread }, [listChats], async () => textResult("ran", false))).rejects.toThrow("Permission denied");
  });

  test("an agent that restarts its server goes on talking to desk", async () => {
    const thread = `t-desk-mcp-restart-${process.pid}`;
    temps.push(threadTempDir(thread));
    const desk = await startDeskMcp({ thread }, [listChats], async () => textResult("ran", false));
    const start = () => startServer(desk.server);
    try {
      const first = start();
      expect(await first.client.request("ping", {})).toEqual({});
      first.child.kill("SIGTERM");
      await first.child.exited;
      // A reader the first left behind would take some of these answers.
      const second = start();
      for (let i = 0; i < 20; i++) expect(await second.client.request("ping", {})).toEqual({});
      second.child.stdin.end();
      await second.child.exited;
    } finally {
      desk.stop();
    }
  });

  test("an agent that kills its server, which no trap catches, and starts another goes on talking to desk", async () => {
    const thread = `t-desk-mcp-killed-${process.pid}`;
    temps.push(threadTempDir(thread));
    const desk = await startDeskMcp({ thread }, [listChats], async () => textResult("ran", false));
    try {
      const first = Bun.spawn([desk.server.command, ...desk.server.args], { env: { PATH: "/usr/bin:/bin" }, stdin: "pipe", stdout: "pipe" });
      const answers = first.stdout.getReader();
      first.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      first.stdin.flush();
      expect(new TextDecoder().decode((await answers.read()).value)).toContain('"id":1');
      // As a client that kills its server on drop does: SIGKILL, then both pipes closed.
      first.kill("SIGKILL");
      await first.exited;
      first.stdin.end();
      await answers.cancel();
      // A reader the first left behind would race for each answer, and the request whose answer it took would wait forever.
      const second = startServer(desk.server);
      const initialize = second.client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
      expect(await answeredWithin(initialize, 2000)).toBe(true);
      for (let i = 0; i < 10; i++) expect(await answeredWithin(second.client.request("ping", {}), 2000)).toBe(true);
      second.child.stdin.end();
      await second.child.exited;
    } finally {
      desk.stop();
    }
  });

  test("if desk's own process dies, its relay ends, so nothing is left holding the FIFOs", async () => {
    const thread = `t-desk-mcp-dies-${process.pid}`;
    temps.push(threadTempDir(thread));
    const deskHome = join(base, "desk-home");
    mkdirSync(deskHome, { recursive: true });
    const script = join(base, "dies.ts");
    const source = join(import.meta.dir, "../../src/agents/desk-mcp.ts");
    writeFileSync(script, `import { startDeskMcp } from ${JSON.stringify(source)};
const desk = await startDeskMcp({ thread: process.argv[2] }, [], async () => ({ content: [], isError: true }));
console.log(JSON.stringify(desk.server));
setInterval(() => {}, 1000);
`);
    const env = { ...process.env, HOME: home, DESK_HOME: deskHome };
    const dying = Bun.spawn([process.execPath, script, thread], { env, stdout: "pipe", stderr: "inherit" });
    const lines = dying.stdout.getReader();
    let printed = "";
    while (!printed.includes("\n")) printed += new TextDecoder().decode((await lines.read()).value);
    const server = JSON.parse(printed.split("\n")[0]!);
    // A reader of desk's answers ends only once no process holds that FIFO for
    // writing. It says when its open is done: one still opening once the relay
    // has ended would wait forever for a writer, as if the relay had leaked.
    const readerSide = 'exec 3<"$1" || exit 1\necho open\nexec cat <&3 >/dev/null';
    const reader = Bun.spawn(["/bin/sh", "-c", readerSide, "reader", server.args[3]], { stdout: "pipe" });
    expect(new TextDecoder().decode((await reader.stdout.getReader().read()).value)).toBe("open\n");
    dying.kill("SIGKILL");
    await dying.exited;
    expect(await reader.exited).toBe(0);
  });
});

// As an agent starts a stdio server: its own process, talking on stdin and stdout.
function startServer(server: { command: string; args: string[] }) {
  const child = Bun.spawn([server.command, ...server.args], { env: { PATH: "/usr/bin:/bin" }, stdin: "pipe", stdout: "pipe" });
  const write = (text: string) => {
    child.stdin.write(text);
    child.stdin.flush();
  };
  return { child, client: createAcpClient({ input: child.stdout, output: { write } }) };
}

// False if no answer comes in time, rather than waiting for the test's timeout.
function answeredWithin(asked: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([asked.then(() => true), Bun.sleep(ms).then(() => false)]);
}
