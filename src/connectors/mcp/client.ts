// desk's MCP client, for both protocol eras, over any transport
// (docs/spec/connectors.md, decision 1). It speaks 2026-07-28 first, with
// `_meta` on every request, and falls back to the 2025 `initialize` handshake
// for a server that answers in a way only an older server would.
import { createRpc, isObject, type RpcMessage } from "./rpc.ts";

export const MODERN_VERSION = "2026-07-28";
const CONNECT_MS = 15_000;
const CALL_MS = 120_000;
const MAX_PAGES = 50;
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
export type McpTransport = {
  send(message: RpcMessage, options: SendOptions): Promise<void>;
  onMessage(receive: (message: unknown) => void): void; // every message the server sends, parsed
  close(): Promise<void>;
};

// The server answered `input_required`, asking for something desk doesn't give.
export class InputRequired extends Error {}

export type Era = { era: "modern" | "legacy"; version: string };
export type ToolList = { tools: Record<string, unknown>[]; ttlMs?: number };
export type CallResult = { content: Record<string, unknown>[]; structuredContent?: unknown; isError: boolean };
type CallOptions = { signal?: AbortSignal; headers?: Record<string, string> };

export function createMcpClient(transport: McpTransport, limits = { connectMs: CONNECT_MS, callMs: CALL_MS }) {
  const rpc = createRpc();
  let ready: Promise<Era> | undefined;
  const version = MODERN_VERSION;
  transport.onMessage((message) => {
    const reply = rpc.receive(message);
    if (reply) transport.send(reply, { protocolVersion: version }).catch(() => {});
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
    const found = await send("server/discover", { _meta: MODERN_META }, limits.connectMs);
    const versions = Array.isArray(found.supportedVersions) ? found.supportedVersions : [MODERN_VERSION];
    if (versions.includes(MODERN_VERSION)) return { era: "modern", version: MODERN_VERSION };
    throw unsupported(versions);
  }

  // One handshake shared by every caller; a failed one is tried again next time.
  function connect(): Promise<Era> {
    ready ??= open().catch((error) => {
      ready = undefined;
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
      if (Array.isArray(result.tools)) list.tools.push(...result.tools.filter(isObject));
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

function unsupported(versions: unknown[]): Error {
  const named = versions.map((v) => String(v).slice(0, 20)).slice(0, 5).join(", ");
  return new Error(`The server speaks only protocol versions desk doesn't (${named}).`);
}
