// An in-memory MCP server for tests (docs/spec/connectors.md, "Testing without
// Notion"). It answers through an McpTransport, or over HTTP with fakeMcpHttp;
// CNJ wraps it in stdio.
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
    answer,
    sent,
    methods: () => sent.map((s) => s.message.method ?? "(reply)"),
    say: (message: object) => receive({ jsonrpc: "2.0", ...message }),
  };
}

export type FakeHttpOptions = {
  sse?: boolean; // answer as an event stream: a comment, a progress notification, then the response
  token?: string; // the bearer it wants; anything else gets a 401 with a challenge
  hang?: string[]; // methods whose stream sends a notification and then never answers
};
// What each request carried, with the token shown only as "present".
export type HttpLog = { verb: string; headers: Record<string, string>; message?: RpcMessage };

const PROGRESS = { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 1, progress: 1 } };
const CHALLENGE = 'Bearer resource_metadata="/.well-known/oauth-protected-resource/mcp", scope="default"';
const eventText = (message: unknown) => `data: ${JSON.stringify(message)}\n\n`;
const eventStream = { "content-type": "text/event-stream" };

// The same fake over Streamable HTTP. Without 2026-07-28 in `supported` it is a
// 2025 server: a session id from initialize, required on every later request.
export function fakeMcpHttp(script: FakeScript = {}, options: FakeHttpOptions = {}) {
  const fake = fakeMcp(script);
  const isLegacy = !(script.supported ?? [MODERN]).includes(MODERN);
  const log: HttpLog[] = [];
  const cancelled: string[] = []; // methods whose POST the client closed
  let session: string | null = null;

  async function handle(req: Request): Promise<Response> {
    const headers = Object.fromEntries(req.headers);
    if (headers.authorization) headers.authorization = "present";
    const message = req.method === "POST" ? ((await req.json()) as RpcMessage) : undefined;
    log.push({ verb: req.method, headers, message });
    if (req.method === "DELETE" && isLegacy) return (session = null), new Response(null, { status: 200 });
    if (!message) return new Response(null, { status: 405 });
    const isSignedIn = !options.token || req.headers.get("authorization") === `Bearer ${options.token}`;
    if (!isSignedIn) return new Response(null, { status: 401, headers: { "www-authenticate": CHALLENGE } });
    const isRequest = message.method !== undefined && message.id !== undefined;
    if (!isRequest) return new Response(null, { status: 202 });
    if (options.hang?.includes(message.method!)) return hanging(req, message.method!);
    let reply: { error?: { code: number } };
    try {
      reply = fake.answer(message);
    } catch (error) {
      if (error instanceof NotModern) return new Response(null, { status: 400 });
      throw error;
    }
    const needsSession = isLegacy && message.method !== "initialize" && message.method !== "server/discover";
    const hasSession = session !== null && req.headers.get("mcp-session-id") === session;
    if (needsSession && !hasSession) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Bad Request: No valid session ID provided" } }, { status: 400 });
    const extra: Record<string, string> = {};
    if (isLegacy && message.method === "initialize") session = extra["mcp-session-id"] = crypto.randomUUID();
    const status = !isLegacy && reply.error ? errorStatus(reply.error.code) : 200;
    if (!options.sse) return Response.json(reply, { status, headers: extra });
    return new Response(`: keep-alive\n\n${eventText(PROGRESS)}${eventText(reply)}`, { status, headers: { ...eventStream, ...extra } });
  }

  function hanging(req: Request, method: string): Response {
    req.signal.addEventListener("abort", () => cancelled.push(method));
    const body = new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode(eventText(PROGRESS))) });
    return new Response(body, { headers: eventStream });
  }

  return { handle, log, cancelled, session: () => session };
}

// A modern server answers an unknown method with 404 and a header or version problem with 400.
function errorStatus(code: number): number {
  if (code === -32601) return 404;
  return [-32020, -32021, -32022].includes(code) ? 400 : 200;
}

// `bun test/connectors/fake-mcp.ts --http [port] [--legacy] [--sse]` serves it on
// 127.0.0.1 for the golden paths, printing each request's log line.
if (import.meta.main && process.argv.includes("--http")) {
  const port = Number(process.argv.slice(2).find((arg) => /^\d+$/.test(arg)) ?? 0);
  const schema = (property: string) => ({ type: "object", properties: { [property]: { type: "string" } } });
  const tools = [
    { name: "notion-search", description: "Search the workspace.", inputSchema: schema("query"), annotations: { readOnlyHint: true } },
    { name: "notion-fetch", description: "Fetch a page.", inputSchema: schema("id"), annotations: { readOnlyHint: true } },
    { name: "notion-create-pages", description: "Create pages.", inputSchema: schema("title") },
  ];
  const call = (name: string, args: unknown) => ({ content: [{ type: "text", text: `${name} ran with ${JSON.stringify(args)}` }] });
  const supported = process.argv.includes("--legacy") ? ["2025-11-25"] : undefined;
  const fake = fakeMcpHttp({ supported, tools, call }, { sse: process.argv.includes("--sse") });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: async (req) => {
      const res = await fake.handle(req);
      console.log(JSON.stringify(fake.log.at(-1)));
      return res;
    },
  });
  console.log(`fake MCP server at http://127.0.0.1:${server.port}/mcp`);
}

// `bun test/connectors/fake-mcp.ts --stdio` speaks MCP on stdin and stdout, as
// a local server does (CNJ, G492). Its tools reach for what desk's sandbox
// should refuse: files, the network and desk's environment.
if (import.meta.main && process.argv.includes("--stdio")) {
  const tool = (name: string, description: string) => ({ name, description, inputSchema: { type: "object" } });
  const tools = [
    tool("echo", "Answers with its arguments."),
    tool("read_file", "Reads `path`."),
    tool("fetch_url", "Fetches `url`."),
    tool("env", "Answers with its environment."),
    tool("crash", "Writes `stderr` to stderr and exits 1."),
    tool("slow", "Answers only after `ms`, or never without it."),
    tool("received", "Answers with every message it got."),
  ];
  const fake = fakeMcp({ tools });
  const received: RpcMessage[] = [];
  const text = (value: string, isError = false) => ({ content: [{ type: "text", text: value }], isError });
  const reply = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);

  async function run(name: string, args: Record<string, any>): Promise<object> {
    if (name === "echo") return text(JSON.stringify(args));
    if (name === "env") return text(JSON.stringify(process.env));
    if (name === "received") return text(JSON.stringify(received));
    if (name === "crash") {
      process.stderr.write(`${args.stderr}\n`, () => process.exit(1));
      return new Promise(() => {});
    }
    if (name === "slow") return new Promise((resolve) => args.ms && setTimeout(() => resolve(text("done")), args.ms));
    try {
      if (name === "read_file") return text(await Bun.file(args.path).text());
      if (name === "fetch_url") return text(`HTTP ${(await fetch(args.url)).status}`);
    } catch (error) {
      return text(String(error), true);
    }
    return text(`no tool ${name}`, true);
  }

  async function handle(message: RpcMessage): Promise<void> {
    received.push(message);
    const isRequest = message.method !== undefined && message.id !== undefined;
    if (!isRequest) return;
    if (message.method !== "tools/call") return void reply(fake.answer(message));
    const params = message.params as { name: string; arguments?: Record<string, unknown> };
    reply({ jsonrpc: "2.0", id: message.id, result: await run(params.name, params.arguments ?? {}) });
  }

  process.stderr.write("fake MCP server ready\n");
  for await (const line of console) void handle(JSON.parse(line));
}
