// stdio for desk's MCP client (docs/spec/connectors.md, decision 2, package
// CNJ; [M3]): one JSON-RPC message per line over a local server's stdin and
// stdout. Its stderr is its log, never an error; the last 4 KB is kept so a
// crash can say why. There is no request to close, so Stop sends
// notifications/cancelled. local.ts starts the process and owns its exit.
import type { Readable, Writable } from "node:stream";
import type { McpTransport, SendOptions } from "./client.ts";
import { isObject, type RpcMessage } from "./rpc.ts";

const STDERR_KEPT = 4096;
// The bound net.ts puts on one reply over HTTP: a server that never ends a
// line can't fill desk's memory.
const MAX_LINE = 10 * 1024 * 1024;
// Bun keeps queued writes out of writableLength, so desk counts them itself.
const STDIN_QUEUE_MAX = 8_000_000;
// Bun's JSON.stringify takes seconds on arrays about 27,000 deep, and desk
// stringifies what it echoes or shows: the bound acp/client.ts uses.
const MAX_NESTING = 64;

export type StdioPipes = { stdin: Writable; stdout: Readable; stderr: Readable };
export type StdioTransport = McpTransport & { stderrTail(): string };

// `stop` ends the server's process: on close, and when it breaks the framing
// or stops reading what desk writes.
export function createStdioTransport(pipes: StdioPipes, stop: () => void): StdioTransport {
  let receive: (message: unknown) => void = () => {};
  let stderr = "";
  let parts: string[] = []; // the line being read, kept in pieces so a long one isn't copied per chunk
  let partLength = 0;
  let queued = 0;
  // What stops watching for Stop, for each request still waiting.
  const watching = new Map<RpcMessage["id"], () => void>();

  function keepStderr(text: string): void {
    stderr = (stderr + text).slice(-STDERR_KEPT);
  }

  function deliver(line: string): void {
    const text = line.trim();
    if (!text || isNestedTooDeep(text)) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return; // stdout carries only MCP; anything else is dropped
    }
    // An answer ends its request's watch for Stop; a request of the server's own may reuse the id.
    if (isObject(message) && message.method === undefined) {
      const id = message.id as RpcMessage["id"];
      watching.get(id)?.();
      watching.delete(id);
    }
    receive(message);
  }

  function readStdout(text: string): void {
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      deliver(parts.join("") + text.slice(start, end));
      parts = [];
      partLength = 0;
      start = end + 1;
    }
    const rest = text.slice(start);
    if (rest) parts.push(rest);
    partLength += rest.length;
    if (partLength <= MAX_LINE) return;
    parts = [];
    partLength = 0;
    keepStderr("\ndesk stopped it: it wrote a line over 10 MB on stdout");
    stop();
  }

  function write(message: RpcMessage): void {
    const text = `${JSON.stringify(message)}\n`;
    if (pipes.stdin.write(text)) return;
    queued += text.length;
    if (queued > STDIN_QUEUE_MAX) {
      keepStderr("\ndesk stopped it: it stopped reading its stdin");
      stop();
    }
  }

  function watchStop(id: NonNullable<RpcMessage["id"]>, signal: AbortSignal): void {
    const cancel = () => {
      watching.delete(id);
      write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "The owner pressed Stop." } });
    };
    signal.addEventListener("abort", cancel, { once: true });
    watching.set(id, () => signal.removeEventListener("abort", cancel));
  }

  // Bun reads a pipe for as long as it holds data, so a server writing to
  // either pipe faster than desk reads would keep desk's server and timers
  // from running. Each pipe gets one chunk per turn of the event loop.
  pipes.stderr.setEncoding("utf8");
  pipes.stderr.on("data", (text: string) => {
    keepStderr(text);
    pipes.stderr.pause();
    setImmediate(() => pipes.stderr.resume());
  });
  pipes.stdout.setEncoding("utf8");
  pipes.stdout.on("data", (text: string) => {
    readStdout(text);
    pipes.stdout.pause();
    setImmediate(() => pipes.stdout.resume());
  });
  // Writing to a server that has exited fails with EPIPE; local.ts reports the exit.
  pipes.stdin.on("error", () => {});
  pipes.stdin.on("drain", () => (queued = 0));

  return {
    async send(message: RpcMessage, options: SendOptions) {
      if (!pipes.stdin.writable) throw new Error("The server isn't running.");
      write(message);
      const hasId = message.id !== undefined && message.id !== null;
      const isRequest = typeof message.method === "string" && hasId;
      if (isRequest && options.signal) watchStop(message.id!, options.signal);
    },
    onMessage(handler) {
      receive = handler;
    },
    async close() {
      for (const unwatch of watching.values()) unwatch();
      watching.clear();
      pipes.stdin.end();
      stop();
    },
    stderrTail: () => stderr,
  };
}

// A scan of the text, so a line that deep never reaches JSON.parse's result.
function isNestedTooDeep(line: string): boolean {
  let depth = 0;
  let isInString = false;
  for (let i = 0; i < line.length; i++) {
    const char = line.charCodeAt(i);
    if (isInString) {
      if (char === 92) i++; // a backslash escapes the next character
      else if (char === 34) isInString = false;
    } else if (char === 34) isInString = true;
    else if (char === 91 || char === 123) {
      if (++depth > MAX_NESTING) return true;
    } else if (char === 93 || char === 125) depth--;
  }
  return false;
}
