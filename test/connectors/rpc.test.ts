// JSON-RPC for the MCP client: ids, answers, errors, timeouts, and requests from the server.
import { expect, test } from "bun:test";
import { createRpc, RpcError, RpcTimeout } from "../../src/connectors/mcp/rpc.ts";

test("each request gets the next id, and its answer resolves it", async () => {
  const rpc = createRpc();
  const first = rpc.request("tools/list", { cursor: "a" }, 1000);
  const second = rpc.request("server/discover", undefined, 1000);
  expect(first.message).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { cursor: "a" } });
  expect(second.message).toEqual({ jsonrpc: "2.0", id: 2, method: "server/discover" });
  rpc.receive({ jsonrpc: "2.0", id: 2, result: "second" });
  rpc.receive({ jsonrpc: "2.0", id: 1, result: "first" });
  expect(await first.answer).toBe("first");
  expect(await second.answer).toBe("second");
});

test("an error answer rejects with its code, message and data", async () => {
  const rpc = createRpc();
  const call = rpc.request("tools/call", {}, 1000);
  rpc.receive({ jsonrpc: "2.0", id: 1, error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-11-25"] } } });
  const error = (await call.answer.catch((e) => e)) as RpcError;
  expect(error).toBeInstanceOf(RpcError);
  expect([error.code, error.message, error.data]).toEqual([-32022, "Unsupported protocol version", { supported: ["2025-11-25"] }]);
});

test("an error object without a code or message still rejects plainly", async () => {
  const rpc = createRpc();
  const call = rpc.request("tools/call", {}, 1000);
  rpc.receive({ jsonrpc: "2.0", id: 1, error: {} });
  const error = (await call.answer.catch((e) => e)) as RpcError;
  expect([error.code, error.message]).toEqual([-32603, "error"]);
});

test("`error: null` beside a result is a result", async () => {
  const rpc = createRpc();
  const call = rpc.request("tools/list", {}, 1000);
  rpc.receive({ jsonrpc: "2.0", id: 1, error: null, result: { tools: [] } });
  expect(await call.answer).toEqual({ tools: [] });
});

test("a request with no answer in time rejects with a timeout", async () => {
  const rpc = createRpc();
  const call = rpc.request("server/discover", {}, 10);
  const error = (await call.answer.catch((e) => e)) as Error;
  expect(error).toBeInstanceOf(RpcTimeout);
  expect(error.message).toBe("server/discover got no answer in 1 s");
  // A late answer finds nothing waiting.
  expect(rpc.receive({ jsonrpc: "2.0", id: 1, result: {} })).toBeUndefined();
});

test("a request from the server is answered with -32601", () => {
  const rpc = createRpc();
  const reply = rpc.receive({ jsonrpc: "2.0", id: "s1", method: "sampling/createMessage", params: {} });
  expect(reply).toEqual({ jsonrpc: "2.0", id: "s1", error: { code: -32601, message: "Method not found: sampling/createMessage" } });
});

test("notifications, unknown ids and non-JSON-RPC values change nothing", async () => {
  const rpc = createRpc();
  const call = rpc.request("tools/list", {}, 1000);
  expect(rpc.receive({ jsonrpc: "2.0", method: "notifications/progress", params: {} })).toBeUndefined();
  expect(rpc.receive({ jsonrpc: "2.0", id: 7, result: "stray" })).toBeUndefined();
  expect(rpc.receive({ id: 1, result: "not json-rpc" })).toBeUndefined();
  expect(rpc.receive("text")).toBeUndefined();
  rpc.receive({ jsonrpc: "2.0", id: 1, result: "real" });
  expect(await call.answer).toBe("real");
});

test("fail ends one request; failAll ends every open one", async () => {
  const rpc = createRpc();
  const one = rpc.request("a", {}, 1000);
  const two = rpc.request("b", {}, 1000);
  const three = rpc.request("c", {}, 1000);
  one.fail(new Error("stopped"));
  rpc.failAll(new Error("closed"));
  expect(((await one.answer.catch((e) => e)) as Error).message).toBe("stopped");
  expect(((await two.answer.catch((e) => e)) as Error).message).toBe("closed");
  expect(((await three.answer.catch((e) => e)) as Error).message).toBe("closed");
});

test("a notification message has no id", () => {
  const rpc = createRpc();
  expect(rpc.notification("notifications/initialized")).toEqual({ jsonrpc: "2.0", method: "notifications/initialized" });
  expect(rpc.notification("notifications/cancelled", { requestId: 3 })).toEqual({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } });
});
