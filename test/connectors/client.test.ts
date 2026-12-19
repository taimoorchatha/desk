// The MCP client against the in-memory fake: the modern era, paging, results, cancelling.
import { expect, test } from "bun:test";
import { createMcpClient, InputRequired } from "../../src/connectors/mcp/client.ts";
import { fakeMcp, type FakeScript } from "./fake-mcp.ts";

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "desk", version: "0.1" },
};
const tool = (name: string) => ({ name, inputSchema: { type: "object" } });

function setup(script: FakeScript = {}, limits = { connectMs: 1000, callMs: 1000 }) {
  const server = fakeMcp(script);
  return { server, client: createMcpClient(server.transport, limits) };
}

test("a modern server: discover once, then every request carries _meta and no capabilities", async () => {
  const { server, client } = setup({ tools: [tool("search")] });
  await client.listTools();
  await client.callTool("search", { query: "roadmap" });
  expect(server.methods()).toEqual(["server/discover", "tools/list", "tools/call"]);
  for (const { message, options } of server.sent) {
    expect((message.params as any)._meta).toEqual(META);
    expect(options.protocolVersion).toBe("2026-07-28");
  }
  expect(server.sent[2]!.message.params).toEqual({ name: "search", arguments: { query: "roadmap" }, _meta: META });
});

test("listTools reads every page and keeps the first page's ttlMs", async () => {
  const { server, client } = setup({ tools: ["a", "b", "c", "d", "e"].map(tool), pageSize: 2 });
  const list = await client.listTools();
  expect(list.tools.map((t) => t.name)).toEqual(["a", "b", "c", "d", "e"]);
  expect(list.ttlMs).toBe(300_000);
  expect(server.sent.map((s) => (s.message.params as any).cursor)).toEqual([undefined, undefined, "2", "4"]);
});

// A hostile server could otherwise send 50 pages of 10 MB each and fill desk's memory.
test("listTools stops once the server lists more than 1,000 tools", async () => {
  const many = Array.from({ length: 1_500 }, (_, i) => tool(`t${i}`));
  const paged = setup({ tools: many, pageSize: 100 });
  await expect(paged.client.listTools()).rejects.toThrow("The server listed more than 1000 tools.");
  expect(paged.server.methods().filter((method) => method === "tools/list")).toHaveLength(11);
  const onePage = setup({ tools: many.slice(0, 1_001) });
  await expect(onePage.client.listTools()).rejects.toThrow("The server listed more than 1000 tools.");
  const atTheLimit = setup({ tools: many.slice(0, 1_000), pageSize: 300 });
  expect((await atTheLimit.client.listTools()).tools).toHaveLength(1_000);
});

test("a call's result: content objects, structuredContent, isError; no resultType counts as complete", async () => {
  const { client } = setup({ call: () => ({ content: [{ type: "text", text: "hi" }, "junk"], structuredContent: { n: 1 }, isError: true }) });
  expect(await client.callTool("x", {})).toEqual({ content: [{ type: "text", text: "hi" }], structuredContent: { n: 1 }, isError: true });
});

test("input_required is refused: desk gives no input", async () => {
  const { client } = setup({ call: () => ({ resultType: "input_required", inputRequests: {} }) });
  expect(await client.callTool("x", {}).catch((e) => e)).toBeInstanceOf(InputRequired);
});

// Under 2026-07-28 a client MUST NOT send JSON-RPC responses.
test("a modern server's request is dropped, with nothing sent back", async () => {
  const { server, client } = setup();
  await client.connect();
  for (let i = 0; i < 100; i++) server.say({ id: `s${i}`, method: "elicitation/create", params: {} });
  expect(server.methods()).toEqual(["server/discover"]);
});

test("Stop cancels a call, and the transport gets the signal", async () => {
  const { server, client } = setup({ silent: ["tools/call"] });
  const stop = new AbortController();
  const call = client.callTool("slow", {}, { signal: stop.signal, headers: { region: "Region" } });
  await Bun.sleep(5);
  stop.abort();
  expect(((await call.catch((e) => e)) as Error).message).toBe("Cancelled");
  expect(server.sent.at(-1)!.options).toMatchObject({ signal: stop.signal, headers: { region: "Region" } });
});

test("a failed send ends the request; the next request connects again", async () => {
  const { server, client } = setup({ sendError: new Error("401 Unauthorized") });
  expect(((await client.listTools().catch((e) => e)) as Error).message).toBe("401 Unauthorized");
  expect(((await client.listTools().catch((e) => e)) as Error).message).toBe("401 Unauthorized");
  expect(server.methods()).toEqual(["server/discover", "server/discover"]);
});

// The 2025 era: a server that answers discover in a way only an older one would.
const LEGACY = { supported: ["2025-11-25"], tools: [tool("search")] };

async function expectLegacy(script: FakeScript, limits?: { connectMs: number; callMs: number }) {
  const { server, client } = setup(script, limits);
  expect(await client.connect()).toEqual({ era: "legacy", version: "2025-11-25" });
  await client.callTool("search", { q: "x" });
  return server;
}

test("-32601 to discover falls back to initialize; later requests carry no _meta", async () => {
  const server = await expectLegacy(LEGACY);
  expect(server.methods()).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/call"]);
  expect(server.sent[1]!.message.params).toEqual({ protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "desk", version: "0.1" } });
  expect(server.sent[3]!.message.params).toEqual({ name: "search", arguments: { q: "x" } });
  expect(server.sent.slice(1).map((s) => s.options.protocolVersion)).toEqual(["2025-11-25", "2025-11-25", "2025-11-25"]);
});

test("a legacy server's request mid-call is answered with -32601", async () => {
  const { server, client } = setup({ ...LEGACY, silent: ["tools/call"] });
  const call = client.callTool("slow", {}, { signal: AbortSignal.timeout(50) }).catch((e) => e);
  await Bun.sleep(5);
  server.say({ id: "s1", method: "elicitation/create", params: {} });
  await call;
  expect(server.sent.at(-1)!.message).toEqual({ jsonrpc: "2.0", id: "s1", error: { code: -32601, message: "Method not found: elicitation/create" } });
  expect(server.sent.at(-1)!.options.protocolVersion).toBe("2025-11-25");
});

test("a discover with no answer in time falls back too", async () => {
  await expectLegacy({ ...LEGACY, silent: ["server/discover"] }, { connectMs: 20, callMs: 1000 });
});

test("a reply the transport reports as not modern (an HTTP 400 without a modern error) falls back", async () => {
  await expectLegacy({ ...LEGACY, refuseWith: "not-modern" });
});

test("-32022 falls back only when the server lists a 2025 version", async () => {
  await expectLegacy({ supported: ["2027-01-01", "2025-11-25"], refuseWith: "unsupported-version" });
  const { server, client } = setup({ supported: ["2027-01-01"], refuseWith: "unsupported-version" });
  const error = (await client.connect().catch((e) => e)) as Error;
  expect(error.message).toBe("Unsupported protocol version");
  expect(server.methods()).toEqual(["server/discover"]);
});

test("an initialize answer with a version desk doesn't speak is refused", async () => {
  const { client } = setup({ supported: ["2024-11-05"] });
  expect(((await client.connect().catch((e) => e)) as Error).message).toBe("The server speaks only protocol versions desk doesn't (2024-11-05).");
});

test("an error that isn't a protocol answer (a 401, a lost network) never falls back", async () => {
  const { server, client } = setup({ ...LEGACY, sendError: new Error("401 Unauthorized") });
  await client.connect().catch(() => {});
  expect(server.methods()).toEqual(["server/discover"]);
});
