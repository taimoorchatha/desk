// An in-memory MCP server for tests (docs/spec/connectors.md, "Testing without
// Notion"). It answers through an McpTransport; CNC and CNJ wrap it in HTTP and stdio.
import { NotModern, type McpTransport, type SendOptions } from "../../src/connectors/mcp/client.ts";
import type { RpcMessage } from "../../src/connectors/mcp/rpc.ts";

export type FakeScript = {
  // The protocol versions it speaks. Without 2026-07-28 it is an older server:
  // it answers `initialize` when it lists a 2025 version.
  supported?: string[];
  // How it refuses a modern request it doesn't speak: an older server doesn't
  // know server/discover; a modern one names the versions it has; over HTTP an
  // older one answers 400 with no JSON-RPC body, which the transport reports.
  refuseWith?: "method-not-found" | "unsupported-version" | "not-modern";
  tools?: Record<string, unknown>[];
  pageSize?: number;
  call?(name: string, args: unknown): unknown; // a tools/call result
  silent?: string[]; // methods it never answers
  sendError?: Error; // every send fails with this, as a 401 or a lost network would
};

const MODERN = "2026-07-28";

export function fakeMcp(script: FakeScript = {}) {
  const supported = script.supported ?? [MODERN];
  const sent: { message: RpcMessage; options: SendOptions }[] = [];
  let receive: (message: unknown) => void = () => {};

  const ok = (id: unknown, result: object) => ({ jsonrpc: "2.0", id, result });
  const fail = (id: unknown, code: number, message: string, data?: unknown) => ({ jsonrpc: "2.0", id, error: { code, message, data } });

  function answer(message: RpcMessage): object {
    const { id, method } = message;
    const params = (message.params ?? {}) as Record<string, any>;
    const asked = params._meta?.["io.modelcontextprotocol/protocolVersion"];
    if (method === "initialize") {
      const legacy = supported.find((v) => v < "2026");
      return legacy ? ok(id, { protocolVersion: legacy, capabilities: { tools: {} }, serverInfo: { name: "fake" } }) : fail(id, -32601, "Method not found");
    }
    const isModernRequest = asked !== undefined;
    if (isModernRequest && !supported.includes(asked)) {
      if (script.refuseWith === "not-modern") throw new NotModern("HTTP 400");
      if (script.refuseWith === "unsupported-version") return fail(id, -32022, "Unsupported protocol version", { supported, requested: asked });
      return fail(id, -32601, `Method not found: ${method}`);
    }
    if (method === "server/discover") return ok(id, { resultType: "complete", supportedVersions: supported, capabilities: { tools: {} }, ttlMs: 60_000 });
    if (method === "tools/list") return listPage(id, Number(params.cursor ?? 0));
    if (method === "tools/call") return ok(id, (script.call?.(params.name, params.arguments) ?? { content: [{ type: "text", text: `ran ${params.name}` }] }) as object);
    return fail(id, -32601, `Method not found: ${method}`);
  }

  function listPage(id: unknown, start: number): object {
    const tools = script.tools ?? [];
    const size = script.pageSize ?? tools.length;
    const result: Record<string, unknown> = { tools: tools.slice(start, start + size), ttlMs: 300_000 };
    if (start + size < tools.length) result.nextCursor = String(start + size);
    return ok(id, result);
  }

  const transport: McpTransport = {
    async send(message, options) {
      sent.push({ message, options });
      if (script.sendError) throw script.sendError;
      const isRequest = message.method !== undefined && message.id !== undefined;
      if (!isRequest || script.silent?.includes(message.method!)) return;
      const reply = answer(message);
      queueMicrotask(() => receive(reply));
    },
    onMessage(handler) {
      receive = handler;
    },
    async close() {},
  };

  return {
    transport,
    sent,
    methods: () => sent.map((s) => s.message.method ?? "(reply)"),
    say: (message: object) => receive({ jsonrpc: "2.0", ...message }),
  };
}
