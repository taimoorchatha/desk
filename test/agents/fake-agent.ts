// A scripted ACP agent for tests: `bun test/agents/fake-agent.ts` speaks ACP v1 on
// stdio. FAKE_ACP_SCRIPT names a JSON file saying what to do on each prompt;
// FAKE_ACP_LOG names a file that gets every message received, one JSON per line.
// See test/agents/scripts/hello.json for the shape. An `mcp` step calls the
// first MCP server session/new gave it, as an agent calls a tool's server;
// "$chat" and "$memory" in its params stand for the last chat id ("(id …)")
// and memory id ("Saved as mem-…") an answer named.
import { appendFileSync, readFileSync } from "node:fs";
import { AcpError, type AcpClient, createAcpClient } from "../../src/agents/acp/client.ts";

type Step = Record<string, any>;
type Script = {
  protocolVersion?: unknown;
  authStatus?: string; // answers auth/status; left out, the method is unknown
  capabilities?: { loadSession?: boolean; resume?: boolean };
  savedSessions?: Record<string, object[]>; // session id to the updates session/load replays
  cancelDelayMs?: number; // how slowly a cancelled prompt answers
  ignoreCancel?: boolean; // a cancel cuts a sleep short, but the prompt ends as scripted
  newSessionError?: { code: number; message: string };
  sessionId?: string; // what session/new answers; left out, fake-session-N
  hangOn?: string; // a method the agent never answers
  configOptions?: object[]; // what session/new, load and resume report
  modes?: object; // what session/new reports as the session's modes
  refuseConfig?: string; // a config option id set_config_option refuses
  optionsAfter?: Record<string, object[]>; // "configId=value" to the configOptions set_config_option answers
  prompts?: { steps: Step[]; stopReason?: string }[]; // the Nth prompt runs the Nth; the last repeats
  mcpProtocolVersion?: string; // what the MCP client asks for; left out, 2025-06-18
};

const script: Script = JSON.parse(readFileSync(process.env.FAKE_ACP_SCRIPT ?? "", "utf8"));
const logPath = process.env.FAKE_ACP_LOG;
let sessions = 0;
let prompts = 0;
let mcpServers: { command: string; args: string[]; env: { name: string; value: string }[] }[] = [];
let mcp: Promise<AcpClient> | undefined;
const named = { $chat: "", $memory: "" };
let cancelAsked = false;
const cancelWaiters: (() => void)[] = [];
const untilCancel = () => new Promise<void>((resolve) => (cancelAsked ? resolve() : cancelWaiters.push(resolve)));

function logged(method: string, params: unknown): void {
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ method, params })}\n`);
}

// Every message from desk is logged as its line arrives, so the log keeps the
// order desk wrote in. Logged from the client's callbacks, a request's answer
// would land a microtask late, after a notification read from the same chunk.
// An answer is to the fake's only request, session/request_permission.
function loggedOnArrival(input: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let partial = "";
  const logLine = (line: string) => {
    const message = JSON.parse(line);
    if (typeof message.method === "string") logged(message.method, message.params);
    else if ("result" in message) logged("permission.answer", message.result);
  };
  return input.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n");
      partial = lines.pop()!;
      for (const line of lines) logLine(line);
      controller.enqueue(chunk);
    },
  }));
}

const requests: Record<string, (params: any) => unknown> = {
  initialize: () => ({
    protocolVersion: script.protocolVersion ?? 1,
    agentCapabilities: {
      loadSession: script.capabilities?.loadSession ?? false,
      promptCapabilities: {},
      sessionCapabilities: script.capabilities?.resume ? { resume: {} } : {},
    },
    authMethods: [],
    agentInfo: { name: "fake-agent", version: "1.0.0" },
  }),
  "auth/status": () => {
    if (!script.authStatus) throw new AcpError(-32601, "Method not found");
    return { status: script.authStatus };
  },
  "session/new": (params) => {
    mcpServers = params?.mcpServers ?? [];
    if (script.newSessionError) throw new AcpError(script.newSessionError.code, script.newSessionError.message);
    return { sessionId: script.sessionId ?? `fake-session-${++sessions}`, configOptions: script.configOptions, modes: script.modes };
  },
  "session/load": (params) => {
    mcpServers = params.mcpServers ?? [];
    const replay = script.savedSessions?.[params.sessionId];
    if (!replay) throw new AcpError(-32602, "Session not found");
    for (const update of replay) client.notify("session/update", { sessionId: params.sessionId, update });
    return script.configOptions ? { configOptions: script.configOptions } : null;
  },
  "session/resume": (params) => {
    mcpServers = params.mcpServers ?? [];
    if (!script.savedSessions?.[params.sessionId]) throw new AcpError(-32602, "Session not found");
    return {};
  },
  "session/set_mode": () => ({}),
  "session/set_config_option": (params) => {
    if (params.configId === script.refuseConfig) throw new AcpError(-32602, "Invalid value");
    const after = script.optionsAfter?.[`${params.configId}=${params.value}`];
    return after ? { configOptions: after } : {};
  },
  "session/prompt": async (params) => runPrompt(params.sessionId),
};

const client = createAcpClient({
  input: loggedOnArrival(Bun.stdin.stream()),
  output: { write: (text) => process.stdout.write(text) },
  requests: Object.fromEntries(
    Object.entries(requests).map(([method, handler]) => [method, (params: unknown) => (method === script.hangOn ? new Promise(() => {}) : handler(params))]),
  ),
  onNotification: (method) => {
    if (method !== "session/cancel") return;
    cancelAsked = true;
    for (const wake of cancelWaiters.splice(0)) wake();
  },
});

async function runPrompt(sessionId: string): Promise<unknown> {
  const all = script.prompts ?? [{ steps: [{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } }] }];
  const prompt = all[Math.min(prompts++, all.length - 1)]!;
  cancelAsked = false;
  for (const step of prompt.steps) {
    await runStep(sessionId, step);
    if (!cancelAsked || script.ignoreCancel) continue;
    await Bun.sleep(script.cancelDelayMs ?? 0);
    return { stopReason: "cancelled" };
  }
  return { stopReason: prompt.stopReason ?? "end_turn" };
}

// Started on first use, as an agent starts the servers a session gave it, and initialized.
function mcpClient(): Promise<AcpClient> {
  mcp ??= (async () => {
    const server = mcpServers[0];
    if (!server) throw new Error("the session gave no MCP server");
    const env: Record<string, string | undefined> = { ...process.env };
    for (const { name, value } of server.env) env[name] = value;
    const child = Bun.spawn([server.command, ...server.args], { env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const write = (text: string) => {
      child.stdin.write(text);
      child.stdin.flush();
    };
    const client = createAcpClient({ input: child.stdout, output: { write } });
    const protocolVersion = script.mcpProtocolVersion ?? "2025-06-18";
    const answer = await client.request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "fake-agent", version: "1.0.0" } });
    logged("mcp.initialize", answer);
    client.notify("notifications/initialized");
    return client;
  })();
  return mcp;
}

async function mcpRequest(request: { method: string; params?: unknown }): Promise<void> {
  try {
    const client = await mcpClient();
    const params = JSON.parse(JSON.stringify(request.params ?? {}).replaceAll(/\$chat|\$memory/g, (name) => named[name as keyof typeof named]));
    const result = await client.request(request.method, params);
    const text = JSON.stringify(result);
    named.$chat = text.match(/\(id ([0-9a-f-]{36})\)/)?.[1] ?? named.$chat;
    named.$memory = text.match(/Saved as (mem-\w+)/)?.[1] ?? named.$memory;
    logged("mcp.answer", { method: request.method, result });
  } catch (err) {
    const error = err instanceof AcpError ? { code: err.code, message: err.message } : { message: String(err) };
    logged("mcp.answer", { method: request.method, error });
  }
}

async function runStep(sessionId: string, step: Step): Promise<void> {
  if (step.update) client.notify("session/update", { sessionId, update: step.update });
  if (step.raw !== undefined) process.stdout.write(`${step.raw}\n`);
  if (step.stderr !== undefined) process.stderr.write(`${step.stderr}\n`);
  if (step.sleep) await Promise.race([Bun.sleep(step.sleep), untilCancel()]);
  if (step.wait === "cancel") await untilCancel();
  if (step.permission) {
    // A client that answers "cancelled" is stopping the turn; the loop above ends it.
    const asking = client.request("session/request_permission", { sessionId, ...step.permission });
    // noWait: an agent that gives up on its question and goes on without the answer.
    if (step.noWait) asking.catch(() => {});
    else await asking;
  }
  // afterMs: sent that long later, without waiting, such as after the turn has ended.
  if (step.mcp && step.afterMs) setTimeout(() => void mcpRequest(step.mcp), step.afterMs);
  else if (step.mcp && step.noWait) void mcpRequest(step.mcp);
  else if (step.mcp) await mcpRequest(step.mcp);
  if (step.error) throw new AcpError(step.error.code, step.error.message);
  if (step.crash !== undefined) process.exit(step.crash);
}

await client.closed;
// An MCP server it started would keep it running; an agent ends when its client goes.
process.exit(0);
