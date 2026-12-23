// The ACP client against an in-memory agent: framing, answers, requests from the agent, exit.
import { expect, test } from "bun:test";
import { AcpError, createAcpClient, type AcpClientOptions } from "../../src/agents/acp/client.ts";

function agent(options: Partial<AcpClientOptions> = {}) {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const input = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  const sent: any[] = [];
  const output = {
    write(text: string) {
      for (const line of text.split("\n")) if (line !== "") sent.push(JSON.parse(line));
    },
  };
  const client = createAcpClient({ input, output, ...options });
  return {
    client,
    sent,
    say: (text: string) => controller.enqueue(encoder.encode(text)),
    sayBytes: (bytes: Uint8Array) => controller.enqueue(bytes),
    sayJson: (message: object) => controller.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)),
    exit: () => controller.close(),
  };
}

test("a request is one line with an id, and its answer resolves it", async () => {
  const a = agent();
  const answer = a.client.request("initialize", { protocolVersion: 1 });
  expect(a.sent).toEqual([{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }]);
  a.sayJson({ id: 1, result: { protocolVersion: 1 } });
  expect(await answer).toEqual({ protocolVersion: 1 });
});

test("answers that arrive out of order go to the right request", async () => {
  const a = agent();
  const first = a.client.request("one");
  const second = a.client.request("two");
  a.sayJson({ id: 2, result: "second" });
  a.sayJson({ id: 1, result: "first" });
  expect(await first).toBe("first");
  expect(await second).toBe("second");
});

test("an error answer rejects with its code, message and data", async () => {
  const a = agent();
  const answer = a.client.request("session/new");
  a.sayJson({ id: 1, error: { code: -32000, message: "Authentication required", data: { why: "signed out" } } });
  const error = (await answer.catch((e) => e)) as AcpError;
  expect(error).toBeInstanceOf(AcpError);
  expect([error.code, error.message, error.data]).toEqual([-32000, "Authentication required", { why: "signed out" }]);
});

test("a notification is one line without an id", () => {
  const a = agent();
  a.client.notify("session/cancel", { sessionId: "s1" });
  expect(a.sent).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }]);
});

test("a line split across chunks, even inside a character, is read whole", async () => {
  const seen: unknown[] = [];
  const a = agent({ onNotification: (method, params) => seen.push([method, params]) });
  const bytes = new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { text: "héllo" } })}\n`);
  const cut = bytes.indexOf(0xc3) + 1;
  a.sayBytes(bytes.subarray(0, cut));
  a.sayBytes(bytes.subarray(cut));
  await Bun.sleep(5);
  expect(seen).toEqual([["session/update", { text: "héllo" }]]);
});

test("the agent's request goes to its handler and the result goes back with its id", async () => {
  const a = agent({ requests: { "session/request_permission": async (params) => ({ got: params }) } });
  a.sayJson({ id: "p1", method: "session/request_permission", params: { n: 1 } });
  await Bun.sleep(5);
  expect(a.sent).toEqual([{ jsonrpc: "2.0", id: "p1", result: { got: { n: 1 } } }]);
});

test("answered() resolves only once every request the agent sent is answered and written", async () => {
  let answerNow!: (value: unknown) => void;
  const a = agent({ requests: { "session/request_permission": () => new Promise((resolve) => (answerNow = resolve)) } });
  a.sayJson({ id: "p1", method: "session/request_permission", params: {} });
  await Bun.sleep(5);
  let isAnswered = false;
  const answered = a.client.answered().then(() => (isAnswered = true));
  await Bun.sleep(5);
  expect(isAnswered).toBe(false);
  answerNow({ outcome: { outcome: "cancelled" } });
  await answered;
  expect(a.sent).toEqual([{ jsonrpc: "2.0", id: "p1", result: { outcome: { outcome: "cancelled" } } }]);
  // With nothing open it resolves at once.
  await a.client.answered();
});

test("a request nobody handles gets -32601", async () => {
  const a = agent();
  a.sayJson({ id: 7, method: "_kiro.dev/whatever" });
  await Bun.sleep(5);
  expect(a.sent[0]).toMatchObject({ id: 7, error: { code: -32601 } });
});

test("a handler's AcpError keeps its code; any other error is -32603", async () => {
  const a = agent({
    requests: {
      bad: () => {
        throw new AcpError(-32602, "no options");
      },
      boom: () => {
        throw new Error("boom");
      },
    },
  });
  a.sayJson({ id: 1, method: "bad" });
  a.sayJson({ id: 2, method: "boom" });
  await Bun.sleep(5);
  expect(a.sent[0]).toMatchObject({ id: 1, error: { code: -32602, message: "no options" } });
  expect(a.sent[1]).toMatchObject({ id: 2, error: { code: -32603, message: "boom" } });
});

test("a notification with no listener, and lines that are not messages, are skipped", async () => {
  const a = agent();
  a.say("starting up\n");
  a.say('{"level":"info","msg":"a log line as JSON"}\n');
  a.sayJson({ method: "_kiro.dev/metadata" });
  const answer = a.client.request("ping");
  a.sayJson({ id: 1, result: "pong" });
  expect(await answer).toBe("pong");
  expect(a.client.noise()).toEqual(["starting up", '{"level":"info","msg":"a log line as JSON"}']);
});

test("only the last few noise lines are kept", async () => {
  const a = agent();
  for (let n = 1; n <= 8; n++) a.say(`log ${n}\n`);
  a.exit();
  await a.client.closed;
  expect(a.client.noise()).toEqual(["log 4", "log 5", "log 6", "log 7", "log 8"]);
});

test("when the agent exits, open and later requests fail with 'the agent exited'", async () => {
  const a = agent();
  const open = a.client.request("session/prompt");
  a.exit();
  await a.client.closed;
  expect(((await open.catch((e) => e)) as Error).message).toBe("the agent exited");
  expect(((await a.client.request("late").catch((e) => e)) as Error).message).toBe("the agent exited");
});

test("a last line with no newline is still read before the exit", async () => {
  const seen: string[] = [];
  const a = agent({ onNotification: (method) => seen.push(method) });
  a.say('{"jsonrpc":"2.0","method":"last"}');
  a.exit();
  await a.client.closed;
  expect(seen).toEqual(["last"]);
});

test("a write to a dead stdin fails the request instead of throwing", async () => {
  const a = agent({
    output: {
      write() {
        throw new Error("EPIPE");
      },
    },
  });
  expect(((await a.client.request("x").catch((e) => e)) as Error).message).toBe("the agent exited");
  expect(() => a.client.notify("y")).not.toThrow();
});

test("a write whose promise rejects, as Bun's pipe does, fails the request", async () => {
  const a = agent({ output: { write: () => Promise.reject(new Error("EPIPE")) } });
  expect(((await a.client.request("x").catch((e) => e)) as Error).message).toBe("the agent exited");
});

test("an answer with error: null is a result, and the next lines are still read", async () => {
  const a = agent();
  const first = a.client.request("one");
  a.sayJson({ id: 1, result: "fine", error: null });
  expect(await first).toBe("fine");
  const second = a.client.request("two");
  a.sayJson({ id: 2, result: "still reading" });
  expect(await second).toBe("still reading");
});

test("a notification handler that throws does not end the read loop", async () => {
  const a = agent({
    onNotification: () => {
      throw new Error("handler bug");
    },
  });
  a.sayJson({ method: "session/update" });
  const answer = a.client.request("ping");
  a.sayJson({ id: 1, result: "pong" });
  expect(await answer).toBe("pong");
});

test("a request named like an Object.prototype member gets -32601", async () => {
  const a = agent({ requests: {} });
  for (const [id, method] of ["constructor", "toString", "__proto__", "hasOwnProperty"].entries()) a.sayJson({ id: id + 1, method });
  await Bun.sleep(5);
  expect(a.sent.map((reply) => reply.error?.code)).toEqual([-32601, -32601, -32601, -32601]);
});

test("a line nested deeper than 64 levels is noise, not a message", async () => {
  const seen: string[] = [];
  const a = agent({ onNotification: (method) => seen.push(method) });
  const deep = `${"[".repeat(30_000)}${"]".repeat(30_000)}`;
  a.say(`{"jsonrpc":"2.0","method":"deep","params":${deep}}\n`);
  a.sayJson({ method: "after", params: { fine: [[1]] } });
  await Bun.sleep(20);
  expect(seen).toEqual(["after"]);
  expect(a.client.noise()).toHaveLength(1);
});

test("brackets inside strings do not count as nesting", async () => {
  const seen: string[] = [];
  const a = agent({ onNotification: (method) => seen.push(method) });
  a.sayJson({ method: "text", params: { text: `${"[".repeat(500)} \\" ${"{".repeat(500)}` } });
  await Bun.sleep(5);
  expect(seen).toEqual(["text"]);
});

test("a line that never ends is dropped past the cap, and the next line is read", async () => {
  const seen: string[] = [];
  const a = agent({ onNotification: (method) => seen.push(method) });
  const chunk = "x".repeat(1024 * 1024);
  for (let n = 0; n < 33; n++) a.say(chunk);
  a.say(`${chunk}\n`);
  a.sayJson({ method: "after" });
  await Bun.sleep(50);
  expect(seen).toEqual(["after"]);
  expect(a.client.noise()).toEqual(["a line over 32 MB was dropped"]);
});

test("a long valid line under the cap is read whole", async () => {
  const seen: number[] = [];
  const a = agent({ onNotification: (_method, params) => seen.push((params as { text: string }).text.length) });
  const line = JSON.stringify({ jsonrpc: "2.0", method: "big", params: { text: "y".repeat(3_000_000) } });
  for (let at = 0; at < line.length; at += 65_536) a.say(line.slice(at, at + 65_536));
  a.say("\n");
  await Bun.sleep(50);
  expect(seen).toEqual([3_000_000]);
});
