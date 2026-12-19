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

test("a call's result: content objects, structuredContent, isError; no resultType counts as complete", async () => {
  const { client } = setup({ call: () => ({ content: [{ type: "text", text: "hi" }, "junk"], structuredContent: { n: 1 }, isError: true }) });
  expect(await client.callTool("x", {})).toEqual({ content: [{ type: "text", text: "hi" }], structuredContent: { n: 1 }, isError: true });
});

test("input_required is refused: desk gives no input", async () => {
  const { client } = setup({ call: () => ({ resultType: "input_required", inputRequests: {} }) });
  expect(await client.callTool("x", {}).catch((e) => e)).toBeInstanceOf(InputRequired);
});

test("a request from the server mid-call is answered with -32601", async () => {
  const { server, client } = setup({ silent: ["tools/call"] });
  const call = client.callTool("slow", {}, { signal: AbortSignal.timeout(50) }).catch((e) => e);
  await Bun.sleep(5);
  server.say({ id: "s1", method: "elicitation/create", params: {} });
  await call;
  expect(server.sent.at(-1)!.message).toEqual({ jsonrpc: "2.0", id: "s1", error: { code: -32601, message: "Method not found: elicitation/create" } });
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
