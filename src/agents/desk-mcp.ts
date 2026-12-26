// desk's own MCP server for one agent session (docs/spec/acp.md, decision
// 12). The agent starts it from session/new's mcpServers as a stdio server,
// and it reaches desk through two FIFOs in the chat's temp folder, which
// only that chat's sandbox can open, so nothing listens on a socket.
// desk's own process never opens a path the agent can write: a relay,
// sandboxed as the chat's commands are, makes the FIFOs and holds them open,
// and desk talks to the relay over its pipes. The MCP spoken here is the part
// an agent needs to list and call tools: initialize, ping, tools/list and
// tools/call. Anything else is answered "method not found".
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../../package.json";
import { defaultPolicy, sandboxedSpawn, threadTempDir } from "../sandbox/index.ts";
import { AcpError, createAcpClient } from "./acp/client.ts";
import { boundedInput, oneChunkPerTurn } from "./process.ts";

const READY_MS = 10_000;
const MAX_INPUT_CHARS = 1_000_000;
const INVALID_PARAMS = -32602;
// The versions whose tools/list and tools/call desk speaks, newest first.
const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
// System folders only, so a program in a folder the agent can write is never run as cat.
const SYSTEM_PATH = "/usr/bin:/bin";
const READY = "desk/ready";
const INSTRUCTIONS =
  "desk's tools for this chat: start chats under it and read their replies, message the owner's other " +
  "chats, keep notes in the owner's memories, and tell the owner when you need them. Each call runs " +
  "as this chat, under the owner's rules; some ask the owner first.";

// desk's side, sandboxed with no network and only the chat's temp folder. It
// opens each FIFO for reading and writing, so neither open waits for the
// agent and neither copy ends when the agent's side restarts. Then it says
// it is ready, as a JSON-RPC line, and copies requests out and answers in.
// When desk closes its stdin, or desk's process dies, it ends the other copy
// too, so nothing is left holding the FIFOs open.
const DESK_SIDE = [
  'mkfifo -m 600 "$1" "$2" || exit 1',
  'exec 3<>"$1" 4<>"$2" || exit 1',
  `echo '{"jsonrpc":"2.0","method":"${READY}"}'`,
  "cat <&3 &",
  "reader=$!",
  "cat >&4",
  "kill $reader 2>/dev/null",
].join("\n");

// The server the agent starts, inside its own sandbox: a background copy
// forwards the agent's requests into one FIFO, and the server's own process
// copies desk's answers out of the other. So however the agent stops it,
// even with SIGKILL, which no trap catches, no reader is left to take the
// answers meant for a server the agent starts next. Closing its stdin ends
// the copy, which then ends the server. A copy a kill leaves behind holds
// none of the agent's output pipes, and only forwards a pipe nobody writes to.
const AGENT_SIDE = [
  "exec 3<&0",
  "server=$$",
  '( cat <&3; kill $server ) >"$2" 2>/dev/null &',
  'exec cat "$1"',
].join("\n");

export type McpTool = { name: string; description: string; inputSchema: Record<string, unknown> };
export type McpCallResult = { content: { type: "text"; text: string }[]; isError: boolean };
// ACP's McpServerStdio, as session/new, load and resume take it.
export type McpServerEntry = { name: string; command: string; args: string[]; env: { name: string; value: string }[] };
export type DeskMcp = { server: McpServerEntry; stop(): void };
type CallTool = (name: string, input: unknown) => Promise<McpCallResult>;

export function textResult(text: string, isError: boolean): McpCallResult {
  return { content: [{ type: "text", text }], isError };
}

// Resolves once the relay holds both FIFOs, with the entry for mcpServers.
export async function startDeskMcp(chat: { thread: string }, tools: McpTool[], callTool: CallTool): Promise<DeskMcp> {
  const threadTmp = threadTempDir(chat.thread);
  const name = `desk-mcp-${crypto.randomUUID()}`;
  const toDesk = join(threadTmp, `${name}-in`);
  const toAgent = join(threadTmp, `${name}-out`);
  const stopper = new AbortController();
  const stop = () => {
    stopper.abort();
    for (const path of [toDesk, toAgent]) removeName(path);
  };
  const policy = defaultPolicy(threadTmp, threadTmp, false);
  const argv = ["/bin/sh", "-c", DESK_SIDE, "desk-mcp", toDesk, toAgent];
  const relay = sandboxedSpawn(argv, policy, { cwd: threadTmp, env: { PATH: SYSTEM_PATH }, signal: stopper.signal, stdin: "pipe" });
  let stderr = "";
  relay.stderr!.setEncoding("utf8");
  relay.stderr!.on("data", (text: string) => (stderr = (stderr + text).slice(-500)));
  // Writing to a relay that has exited fails with EPIPE; the agent's side then ends.
  relay.stdin!.on("error", () => {});

  const ready = Promise.withResolvers<string>();
  const ended = new Promise<string>((resolve) => {
    relay.once("error", (err) => resolve(err.message));
    // "close", not "exit": a process can exit before its last stderr line is
    // read, which left "mkfifo:" without its reason on macOS.
    relay.once("close", () => resolve(stderr.trim().split("\n").at(-1) || "its relay exited"));
  });
  createAcpClient({
    input: oneChunkPerTurn(relay.stdout!),
    output: boundedInput(relay.stdin!, stop),
    requests: {
      initialize: (params) => ({ protocolVersion: versionFor(params), capabilities: { tools: {} }, serverInfo: { name: "desk", version: packageJson.version }, instructions: INSTRUCTIONS }),
      ping: () => ({}),
      "tools/list": () => ({ tools }),
      "tools/call": (params) => call(tools, callTool, params),
    },
    onNotification: (method) => {
      if (method === READY) ready.resolve(READY);
    },
  });

  let timer: Timer | undefined;
  const timedOut = new Promise<string>((resolve) => (timer = setTimeout(() => resolve("it didn't start in time"), READY_MS)));
  const outcome = await Promise.race([ready.promise, ended, timedOut]).finally(() => clearTimeout(timer));
  if (outcome !== READY) {
    stop();
    throw new Error(outcome);
  }
  const server = { name: "desk", command: "/bin/sh", args: ["-c", AGENT_SIDE, "desk-mcp", toAgent, toDesk], env: [{ name: "PATH", value: SYSTEM_PATH }] };
  return { server, stop };
}

// The client's version when desk speaks it, else desk's newest; the client then decides.
function versionFor(params: unknown): string {
  const asked = (params as { protocolVersion?: unknown } | null)?.protocolVersion;
  const isSpoken = typeof asked === "string" && MCP_VERSIONS.includes(asked);
  return isSpoken ? asked : MCP_VERSIONS[0]!;
}

// The agent's call, checked as anything from the agent is: a tool desk
// listed, with an input small enough to keep in the chat's log.
async function call(tools: McpTool[], callTool: CallTool, params: unknown): Promise<McpCallResult> {
  const { name, arguments: input = {} } = (params ?? {}) as { name?: unknown; arguments?: unknown };
  const isListed = typeof name === "string" && tools.some((tool) => tool.name === name);
  if (!isListed) throw new AcpError(INVALID_PARAMS, `Unknown tool: ${String(name).slice(0, 100)}`);
  if (JSON.stringify(input).length > MAX_INPUT_CHARS) return textResult(`desk ran nothing: the input is over ${MAX_INPUT_CHARS} characters.`, true);
  return callTool(name, input);
}

// unlink removes the name itself, never what a link the agent put there points at.
function removeName(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}
