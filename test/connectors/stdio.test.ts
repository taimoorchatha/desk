import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createMcpClient } from "../../src/connectors/mcp/client.ts";
import { createStdioTransport } from "../../src/connectors/mcp/stdio.ts";

const FAKE = join(import.meta.dir, "fake-mcp.ts");
const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

// Pipes the test holds both ends of, so it decides how the bytes are chunked.
function pipes() {
  const ends = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
  let stopped = 0;
  const transport = createStdioTransport(ends, () => stopped++);
  const got: unknown[] = [];
  transport.onMessage((message) => got.push(message));
  const written = () => {
    let text = "";
    for (let chunk = ends.stdin.read(); chunk !== null; chunk = ends.stdin.read()) text += chunk.toString();
    return text;
  };
  return { ...ends, transport, got, written, stopped: () => stopped };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const options = (signal?: AbortSignal) => ({ protocolVersion: "2026-07-28", signal });

// The fake as a plain child: the sandbox around it is local.ts's, tested in local.test.ts.
function fakeChild() {
  const child = spawn(process.execPath, [FAKE, "--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
  stops.push(() => child.kill());
  const transport = createStdioTransport({ stdin: child.stdin, stdout: child.stdout, stderr: child.stderr }, () => child.kill());
  return { transport, client: createMcpClient(transport) };
}

describe("the stdio transport", () => {
  test("speaks MCP with a server on its stdin and stdout", async () => {
    const { client, transport } = fakeChild();
    expect(await client.connect()).toEqual({ era: "modern", version: "2026-07-28" });
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toContain("echo");
    const echoed = await client.callTool("echo", { text: "line one\nline two" });
    expect(echoed.content).toEqual([{ type: "text", text: '{"text":"line one\\nline two"}' }]);
    expect(transport.stderrTail()).toBe("fake MCP server ready\n");
  });

  test("Stop sends notifications/cancelled for the call it ends", async () => {
    const { client } = fakeChild();
    const stop = new AbortController();
    const call = client.callTool("slow", {}, { signal: stop.signal });
    await Bun.sleep(100);
    stop.abort();
    await expect(call).rejects.toThrow("Cancelled");
    const received = await client.callTool("received", {});
    const messages = JSON.parse(String(received.content[0]!.text)) as { method?: string; id?: number; params?: { requestId?: number } }[];
    const slowId = messages.find((message) => (message.params as any)?.name === "slow")?.id;
    const cancelled = messages.find((message) => message.method === "notifications/cancelled");
    expect(slowId).toBeNumber();
    expect(cancelled?.params?.requestId).toBe(slowId!);
  });

  test("reads a message split across chunks, and several in one chunk", async () => {
    const { stdout, got } = pipes();
    stdout.write('{"jsonrpc":"2.0","id":1,');
    await tick();
    stdout.write('"result":{}}\r\n{"jsonrpc":"2.0","id":2,"result":{}}\nnot json, a banner\n\n{"jsonrpc":"2.0","id":3,"result":"é');
    await tick();
    expect(got).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }, { jsonrpc: "2.0", id: 2, result: {} }]);
    stdout.write('"}\n');
    await tick();
    expect(got.at(-1)).toEqual({ jsonrpc: "2.0", id: 3, result: "é" });
  });

  test("writes each message as one line", async () => {
    const { transport, written } = pipes();
    await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { text: "a\nb" } }, options());
    await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" }, options());
    const lines = written().split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]!).params.text).toBe("a\nb");
    expect(lines[2]).toBe("");
  });

  test("keeps only the last 4 KB of stderr", async () => {
    const { stderr, transport } = pipes();
    stderr.write("x".repeat(5000));
    stderr.write("\npanic: the last line");
    await tick();
    expect(transport.stderrTail()).toHaveLength(4096);
    expect(transport.stderrTail().endsWith("\npanic: the last line")).toBe(true);
  });

  // Bun reads a pipe for as long as it holds data, so an unpaced stderr would starve desk's timers.
  test("a server flooding stderr doesn't stop desk's timers", async () => {
    const flood = "const chunk = 'x'.repeat(65536); function pump() { while (process.stderr.write(chunk)) {} process.stderr.once('drain', pump); } pump();";
    const child = spawn(process.execPath, ["-e", flood], { stdio: ["pipe", "pipe", "pipe"] });
    stops.push(() => child.kill("SIGKILL"));
    const transport = createStdioTransport({ stdin: child.stdin, stdout: child.stdout, stderr: child.stderr }, () => child.kill());
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    await Bun.sleep(1500);
    clearInterval(timer);
    expect(transport.stderrTail()).toContain("xxx");
    expect(ticks).toBeGreaterThan(80);
  });

  test("no cancel for a request already answered", async () => {
    const { transport, stdout, written } = pipes();
    const stop = new AbortController();
    await transport.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: {} }, options(stop.signal));
    stdout.write('{"jsonrpc":"2.0","id":7,"result":{}}\n');
    await tick();
    written();
    stop.abort();
    expect(written()).toBe("");
  });

  // Bun's JSON.stringify takes seconds on arrays tens of thousands deep, so a
  // deep id would stall desk when the -32601 reply echoes it.
  test("a server's request nested deeper than 64 is dropped, so desk never echoes it", async () => {
    const { stdout, got } = pipes();
    const id = (depth: number) => `${"[".repeat(depth)}1${"]".repeat(depth)}`;
    stdout.write(`{"jsonrpc":"2.0","id":${id(63)},"method":"ping"}\n`);
    stdout.write(`{"jsonrpc":"2.0","id":${id(50_000)},"method":"ping"}\n`);
    await tick();
    await tick();
    expect(got).toHaveLength(1);
    expect((got[0] as { method: string }).method).toBe("ping");
  });

  test("an answer nested deeper than 64 is dropped; brackets inside strings don't count", async () => {
    const { stdout, got } = pipes();
    const deep = `${"[".repeat(30_000)}${"]".repeat(30_000)}`;
    stdout.write(`{"jsonrpc":"2.0","id":1,"result":{"structuredContent":${deep}}}\n`);
    stdout.write(`{"jsonrpc":"2.0","id":2,"result":{"text":"${"[{".repeat(100)} \\" ["}}\n`);
    await tick();
    await tick();
    expect(got).toHaveLength(1);
    expect((got[0] as { id: number }).id).toBe(2);
  });

  test("a server that never ends a line is stopped at 10 MB", async () => {
    const { stdout, transport, got, stopped } = pipes();
    const chunk = "x".repeat(1024 * 1024);
    for (let i = 0; i < 11; i++) stdout.write(chunk);
    for (let i = 0; i < 12; i++) await tick();
    expect(stopped()).toBe(1);
    expect(got).toEqual([]);
    expect(transport.stderrTail()).toContain("a line over 10 MB");
  });

  test("close ends stdin and stops the server; a send after it fails", async () => {
    const { transport, stdin, stopped } = pipes();
    await transport.close();
    expect(stdin.writableEnded).toBe(true);
    expect(stopped()).toBe(1);
    await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" }, options())).rejects.toThrow("isn't running");
  });
});
