// desk's MCP client, for both protocol eras, over any transport
// (docs/spec/connectors.md, decision 1). It speaks 2026-07-28 first, with
// `_meta` on every request, and falls back to the 2025 `initialize` handshake
// for a server that answers in a way only an older server would.
import { createRpc, isObject, RpcError, RpcTimeout, type RpcMessage } from "./rpc.ts";

export const MODERN_VERSION = "2026-07-28";
// Older versions differ from 2025-11-25 in nothing desk uses.
const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const UNSUPPORTED_VERSION = -32022;
// HeaderMismatch, MissingRequiredClientCapability, UnsupportedProtocolVersion:
// only a modern server sends these, so they never mean "fall back".
const MODERN_ERRORS = [-32020, -32021, UNSUPPORTED_VERSION];
const CONNECT_MS = 15_000;
const CALL_MS = 120_000;
const MAX_PAGES = 50;
// A chat takes at most 60 tools from a server. Without a bound on the total,
// 50 pages of up to 10 MB each could fill desk's memory.
const MAX_TOOLS = 1000;
const CLIENT_INFO = { name: "desk", version: "0.1" };
// No capabilities: no sampling, elicitation or roots (decision 1).
const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
};

export type SendOptions = {
  protocolVersion: string;
  signal?: AbortSignal; // aborted on Stop: HTTP closes the POST, stdio sends notifications/cancelled
  headers?: Record<string, string>; // tools/call: a parameter path to its x-mcp-header name
};

// How messages reach a server: Streamable HTTP, stdio, or memory in tests.
// A reply that shows a pre-2026 server, such as an HTTP 400 without a modern
// JSON-RPC error in its body, rejects `send` with NotModern.
export type McpTransport = {
  send(message: RpcMessage, options: SendOptions): Promise<void>;
  onMessage(receive: (message: unknown) => void): void; // every message the server sends, parsed
  close(): Promise<void>;
};

export class NotModern extends Error {}
// The server answered `input_required`, asking for something desk doesn't give.
export class InputRequired extends Error {}

export type Era = { era: "modern" | "legacy"; version: string };
export type ToolList = { tools: Record<string, unknown>[]; ttlMs?: number };
export type CallResult = { content: Record<string, unknown>[]; structuredContent?: unknown; isError: boolean };
type CallOptions = { signal?: AbortSignal; headers?: Record<string, string> };

export function createMcpClient(transport: McpTransport, limits = { connectMs: CONNECT_MS, callMs: CALL_MS }) {
  const rpc = createRpc();
  let ready: Promise<Era> | undefined;
  let version = MODERN_VERSION;
  transport.onMessage((message) => {
    const reply = rpc.receive(message);
    // Under 2026-07-28 a client MUST NOT send responses (and a server sends no
    // requests), so only a 2025 server, past initialize, gets the -32601.
    const isLegacy = version !== MODERN_VERSION;
    if (reply && isLegacy) transport.send(reply, { protocolVersion: version }).catch(() => {});
  });

  async function send(method: string, params: object, ms: number, options: CallOptions = {}): Promise<Record<string, unknown>> {
    if (options.signal?.aborted) throw new Error("Cancelled");
    const request = rpc.request(method, params, ms);
    const cancel = () => request.fail(new Error("Cancelled"));
    options.signal?.addEventListener("abort", cancel, { once: true });
    transport.send(request.message, { protocolVersion: version, ...options }).catch((error) => request.fail(error));
    try {
      return readResult(await request.answer);
    } finally {
      options.signal?.removeEventListener("abort", cancel);
    }
  }

  async function open(): Promise<Era> {
    try {
      const found = await send("server/discover", { _meta: MODERN_META }, limits.connectMs);
      const versions = Array.isArray(found.supportedVersions) ? found.supportedVersions : [MODERN_VERSION];
      // Only a modern server answers discover, so its list is the whole answer.
      if (versions.includes(MODERN_VERSION)) return { era: "modern", version: MODERN_VERSION };
      throw unsupported(versions);
    } catch (error) {
      if (!isLegacyAnswer(error)) throw error;
    }
    return initialize();
  }

  async function initialize(): Promise<Era> {
    version = LEGACY_VERSIONS[0]!;
    const params = { protocolVersion: version, capabilities: {}, clientInfo: CLIENT_INFO };
    const result = await send("initialize", params, limits.connectMs);
    const chosen = String(result.protocolVersion);
    if (!LEGACY_VERSIONS.includes(chosen)) throw unsupported([chosen]);
    version = chosen;
    await transport.send(rpc.notification("notifications/initialized"), { protocolVersion: version });
    return { era: "legacy", version };
  }

  // One handshake shared by every caller; a failed one is tried again next time.
  function connect(): Promise<Era> {
    ready ??= open().catch((error) => {
      ready = undefined;
      version = MODERN_VERSION;
      throw error;
    });
    return ready;
  }

  async function request(method: string, params: object, ms: number, options?: CallOptions) {
    const { era } = await connect();
    const withMeta = era === "modern" ? { ...params, _meta: MODERN_META } : params;
    return send(method, withMeta, ms, options);
  }

  async function listTools(): Promise<ToolList> {
    const list: ToolList = { tools: [] };
    let cursor: unknown;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await request("tools/list", cursor === undefined ? {} : { cursor }, limits.connectMs);
      const tools = Array.isArray(result.tools) ? result.tools.filter(isObject) : [];
      if (list.tools.length + tools.length > MAX_TOOLS) throw new Error(`The server listed more than ${MAX_TOOLS} tools.`);
      list.tools.push(...tools);
      if (page === 0 && typeof result.ttlMs === "number") list.ttlMs = result.ttlMs;
      const isLastPage = typeof result.nextCursor !== "string" || result.nextCursor === cursor;
      if (isLastPage) return list;
      cursor = result.nextCursor;
    }
    throw new Error(`The server listed more than ${MAX_PAGES} pages of tools.`);
  }

  async function callTool(name: string, args: Record<string, unknown>, options?: CallOptions): Promise<CallResult> {
    const result = await request("tools/call", { name, arguments: args }, limits.callMs, options);
    const content = Array.isArray(result.content) ? result.content.filter(isObject) : [];
    const call: CallResult = { content, isError: result.isError === true };
    if (result.structuredContent !== undefined) call.structuredContent = result.structuredContent;
    return call;
  }

  async function close(): Promise<void> {
    rpc.failAll(new Error("The connection was closed."));
    await transport.close();
  }

  return { connect, listTools, callTool, close };
}

export type McpClient = ReturnType<typeof createMcpClient>;

// A result without `resultType` comes from an older server and counts as complete.
function readResult(result: unknown): Record<string, unknown> {
  if (!isObject(result)) throw new Error("The server's answer wasn't an object.");
  if (result.resultType === "input_required") throw new InputRequired("The server asked for input desk doesn't give.");
  const isComplete = result.resultType === undefined || result.resultType === "complete";
  if (!isComplete) throw new Error(`The server's answer had an unknown resultType: ${String(result.resultType).slice(0, 50)}`);
  return result;
}

// Any non-modern error or a silence means an older server ([M3], [M4]); a
// modern refusal means "fall back" only when the server lists a legacy version.
function isLegacyAnswer(error: unknown): boolean {
  if (error instanceof NotModern || error instanceof RpcTimeout) return true;
  if (!(error instanceof RpcError)) return false;
  if (!MODERN_ERRORS.includes(error.code)) return true;
  const data = isObject(error.data) ? error.data : {};
  const supported = Array.isArray(data.supported) ? data.supported : [];
  return error.code === UNSUPPORTED_VERSION && supported.some((v) => LEGACY_VERSIONS.includes(v));
}

function unsupported(versions: unknown[]): Error {
  const named = versions.map((v) => String(v).slice(0, 20)).slice(0, 5).join(", ");
  return new Error(`The server speaks only protocol versions desk doesn't (${named}).`);
}
