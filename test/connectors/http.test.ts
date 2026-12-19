// Streamable HTTP against the fake on 127.0.0.1: the headers, JSON and SSE
// replies, Stop closing the POST, the 2025 fallback and its session, and 401s.
import { afterEach, expect, test } from "bun:test";
import { createMcpClient, type McpTransport } from "../../src/connectors/mcp/client.ts";
import { createHttpTransport, headerValue, type HttpOptions, Unauthorized } from "../../src/connectors/mcp/http.ts";
import { RpcError } from "../../src/connectors/mcp/rpc.ts";
import type { NetOptions } from "../../src/connectors/net.ts";
import { type FakeHttpOptions, fakeMcpHttp, type FakeScript } from "./fake-mcp.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

// The owner's local-address switch is on, as the golden paths' fakes need.
const NET: NetOptions = { localAddress: true, deskPort: 1, timeoutMs: 5000 };

function serve(handle: (req: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/mcp`;
}

function setup(script: FakeScript = {}, options: FakeHttpOptions = {}, transport: Partial<HttpOptions> = {}) {
  const fake = fakeMcpHttp(script, options);
  const url = serve(fake.handle);
  const http = createHttpTransport({ url, net: NET, ...transport });
  return { fake, http, client: createMcpClient(http, { connectMs: 2000, callMs: 2000 }) };
}

const regionTool = { tools: [{ name: "query", inputSchema: { type: "object" } }] };

test("each POST carries the version, method and name; marked parameters become Mcp-Param headers", async () => {
  const { fake, client } = setup(regionTool);
  const args = { region: "us-west1", opts: { "a/b": true }, count: 42, greeting: "Hello, 世界", empty: null, query: "SELECT 1" };
  const marks = { "/region": "Region", "/opts/a~1b": "Flag", "/count": "Count", "/greeting": "Greeting", "/empty": "Empty", "/absent": "Absent" };
  await client.callTool("query", args, { headers: marks });
  expect(fake.log.map((entry) => entry.headers["mcp-method"])).toEqual(["server/discover", "tools/call"]);
  const sent = fake.log[1]!.headers;
  expect(sent).toMatchObject({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-name": "query",
    "mcp-param-region": "us-west1",
    "mcp-param-flag": "true",
    "mcp-param-count": "42",
    "mcp-param-greeting": "=?base64?SGVsbG8sIOS4lueVjA==?=",
  });
  expect(Object.keys(sent).filter((name) => name.startsWith("mcp-param-")).sort()).toEqual(["mcp-param-count", "mcp-param-flag", "mcp-param-greeting", "mcp-param-region"]);
  expect(fake.log[0]!.headers["mcp-name"]).toBeUndefined();
  expect(fake.log[1]!.message!.params).toMatchObject({ name: "query", arguments: args });
});

test("values that aren't plain header text go as base64, as [M4]'s table says", () => {
  expect(headerValue("us-west1")).toBe("us-west1");
  expect(headerValue("a\tb c")).toBe("a\tb c");
  expect(headerValue(" padded ")).toBe("=?base64?IHBhZGRlZCA=?=");
  expect(headerValue("line1\nline2")).toBe("=?base64?bGluZTEKbGluZTI=?=");
  expect(headerValue("=?base64?literal?=")).toBe("=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=");
  expect(headerValue("x\r\nInjected: yes")).toBe(`=?base64?${btoa("x\r\nInjected: yes")}?=`);
});

test("a tool name outside header-safe text is sent in Mcp-Name as base64", async () => {
  const { fake, client } = setup();
  await client.callTool("détails", {});
  expect(fake.log[1]!.headers["mcp-name"]).toBe(`=?base64?${Buffer.from("détails").toString("base64")}?=`);
});

test("an SSE reply: notifications are skipped and the response settles the call", async () => {
  const { client } = setup({ ...regionTool, call: () => ({ content: [{ type: "text", text: "streamed" }] }) }, { sse: true });
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["query"]);
  expect(await client.callTool("query", {})).toEqual({ content: [{ type: "text", text: "streamed" }], isError: false });
});

test("SSE parsing: CRLF, comments, other fields, data over several lines, and chunks cut anywhere", async () => {
  const answer = (id: number) => `: hi\r\nevent: message\r\nid: 7\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":${id},"result":{"tools":[{"name":"ü"}]}}\r\n\r\n`;
  const url = serve(async (req) => {
    const { id } = (await req.json()) as { id: number };
    const bytes = new TextEncoder().encode(answer(id));
    // One byte at a time, so a line, a CRLF and the two bytes of "ü" are each split.
    const body = new ReadableStream({ start: (c) => (bytes.forEach((byte) => c.enqueue(new Uint8Array([byte]))), c.close()) });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const client = createMcpClient(createHttpTransport({ url, net: NET }), { connectMs: 2000, callMs: 2000 });
  expect((await client.listTools()).tools).toEqual([{ name: "ü" }]);
});

test("Stop closes the POST, which is how the server learns the call is cancelled", async () => {
  const { fake, client } = setup({}, { hang: ["tools/call"] });
  const stop = new AbortController();
  const call = client.callTool("slow", {}, { signal: stop.signal }).catch((error: Error) => error.message);
  while (fake.log.length < 2) await Bun.sleep(5);
  await Bun.sleep(20);
  stop.abort();
  expect(await call).toBe("Cancelled");
  for (let i = 0; i < 100 && fake.cancelled.length === 0; i++) await Bun.sleep(10);
  expect(fake.cancelled).toEqual(["tools/call"]);
});

test("a stream that ends without the response fails the call instead of waiting out the timeout", async () => {
  const url = serve(() => new Response(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" })}\n\n`, { headers: { "content-type": "text/event-stream" } }));
  const http = createHttpTransport({ url, net: NET });
  const sent = http.send({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { protocolVersion: "2026-07-28" });
  expect(((await sent.catch((error) => error)) as Error).message).toBe("The server ended its answer without a response.");
});

test("a 2025 server's 400 with no JSON-RPC body falls back; its session id is echoed, then ended by DELETE", async () => {
  const { fake, client } = setup({ supported: ["2025-11-25"], refuseWith: "not-modern", ...regionTool });
  expect(await client.connect()).toEqual({ era: "legacy", version: "2025-11-25" });
  await client.callTool("query", {});
  const session = fake.session();
  expect(session).toBeString();
  const verbs = fake.log.map((entry) => `${entry.verb} ${entry.message?.method ?? ""} ${entry.headers["mcp-session-id"] ?? "-"}`.trim());
  expect(verbs).toEqual(["POST server/discover -", "POST initialize -", `POST notifications/initialized ${session}`, `POST tools/call ${session}`]);
  expect(fake.log[3]!.headers["mcp-protocol-version"]).toBe("2025-11-25");
  await client.close();
  expect(fake.log.at(-1)).toMatchObject({ verb: "DELETE", headers: { "mcp-session-id": session, "mcp-protocol-version": "2025-11-25" } });
  expect(fake.session()).toBeNull();
});

test("a 2025 server's JSON-RPC error to discover falls back too", async () => {
  const { client } = setup({ supported: ["2025-11-25"] });
  expect(await client.connect()).toEqual({ era: "legacy", version: "2025-11-25" });
});

test("a modern error in a 400 body is an answer, never a reason to fall back", async () => {
  const { fake, client } = setup({ supported: ["2027-01-01"], refuseWith: "unsupported-version" });
  const error = await client.connect().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(RpcError);
  expect((error as RpcError).code).toBe(-32022);
  expect(fake.log.map((entry) => entry.message?.method)).toEqual(["server/discover"]);
});

test("a 401 gets one fresh token and one retry; a second 401 is Unauthorized with the challenge", async () => {
  const asked: [string, string | undefined][] = [];
  const token = async (url: string, refused?: string) => (asked.push([url, refused]), refused ? "fresh" : "stale");
  const { fake, client } = setup({}, { token: "fresh" }, { token });
  await client.connect();
  const url = asked[0]![0];
  expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  expect(asked).toEqual([[url, undefined], [url, "stale"]]);
  expect(fake.log.map((entry) => entry.headers.authorization)).toEqual(["present", "present"]);

  const refusedAgain = setup({}, { token: "other" }, { token });
  const error = await refusedAgain.client.connect().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Unauthorized);
  expect((error as Unauthorized).challenge).toContain('resource_metadata="/.well-known/oauth-protected-resource/mcp"');
  expect(refusedAgain.fake.log).toHaveLength(2);
});

test("no token: a 401 is Unauthorized at once, with nothing retried", async () => {
  const { fake, client } = setup({}, { token: "needed" });
  expect(await client.connect().catch((caught: unknown) => caught)).toBeInstanceOf(Unauthorized);
  expect(fake.log).toHaveLength(1);
  expect(fake.log[0]!.headers.authorization).toBeUndefined();
});

test("other statuses and content types are plain errors", async () => {
  const send = (http: McpTransport) => http.send({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { protocolVersion: "2026-07-28" }).catch((error: Error) => error.message);
  expect(await send(createHttpTransport({ url: serve(() => new Response("boom", { status: 500 })), net: NET }))).toBe("The server answered HTTP 500.");
  expect(await send(createHttpTransport({ url: serve(() => new Response("<html>")), net: NET }))).toBe("The server answered with text/plain;charset=utf-8, not JSON or an event stream.");
});

test("every request goes through connectorFetch's checks", async () => {
  const { client } = setup({}, {}, { net: { ...NET, localAddress: false } });
  expect(((await client.connect().catch((error) => error)) as Error).message).toStartWith("Refused: that address is on this machine");
});

test("one long SSE line in small chunks is read in linear time", async () => {
  const answer = `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: "a".repeat(4_000_000) } })}\n\n`;
  const bytes = new TextEncoder().encode(answer);
  let offset = 0;
  // 1 KB at a time, as a hostile server can send it; injected, so no socket merges the chunks.
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset + 1024));
      offset += 1024;
    },
  });
  const fetch = async () => new Response(body, { headers: { "content-type": "text/event-stream" } });
  const http = createHttpTransport({ url: "http://127.0.0.1:4199/mcp", net: { ...NET, fetch } });
  const started = performance.now();
  await http.send({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { protocolVersion: "2026-07-28" });
  expect(performance.now() - started).toBeLessThan(1000);
});

test("a 2025 server's requests inside one answer are capped, so desk can't be made to POST thousands of replies", async () => {
  for (const shape of ["sse", "batch"]) {
    let replies = 0;
    const url = serve(async (req) => {
      const message = (await req.json()) as { id?: number; method?: string };
      if (message.method === "server/discover") return new Response(null, { status: 400 });
      if (message.method === "initialize") return Response.json({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-11-25", capabilities: {} } });
      if (message.method === undefined) replies++;
      if (message.method !== "tools/call") return new Response(null, { status: 202 });
      const pings = Array.from({ length: 1000 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1000, method: "ping" }));
      const all = [...pings, { jsonrpc: "2.0", id: message.id, result: { content: [] } }];
      if (shape === "batch") return Response.json(all);
      return new Response(all.map((one) => `data: ${JSON.stringify(one)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    });
    const client = createMcpClient(createHttpTransport({ url, net: NET }), { connectMs: 2000, callMs: 2000 });
    const error = (await client.callTool("x", {}).catch((caught: Error) => caught)) as Error;
    expect(error.message).toBe("The server sent too many requests of its own before its answer.");
    await Bun.sleep(200);
    expect(replies).toBe(10);
  }
});
