// Streamable HTTP for desk's MCP client (docs/spec/connectors.md, decision 2,
// package CNC; [M4]). Every message is its own POST through connectorFetch,
// carrying the headers 2026-07-28 asks for. A reply is one JSON object or an
// SSE stream of messages that ends with the response. Closing the POST is how
// a request is cancelled, so Stop aborts the fetch and nothing else.
import { connectorFetch, METADATA_LIMITS, type NetOptions, TOOL_CALL_LIMITS } from "../net.ts";
import { type McpTransport, NotModern, type SendOptions } from "./client.ts";
import { isObject, type RpcMessage } from "./rpc.ts";

export type HttpOptions = {
  url: string;
  net: NetOptions;
  // The access token to send to `url`, or null for none. The URL is passed so
  // the token store can refuse a token issued for another server. `refused` is
  // the one the server just answered 401 to, so the token store refreshes it once.
  token?: (url: string, refused?: string) => Promise<string | null>;
};

// The server wants a sign-in desk doesn't have. Its WWW-Authenticate says where
// to sign in (decision 7, step 1).
export class Unauthorized extends Error {
  constructor(readonly challenge: string | null) {
    super("desk isn't signed in to it. Reconnect it in Settings, Connectors.");
  }
}

// The methods whose target is mirrored into Mcp-Name, and the param it comes from.
const NAMED: Record<string, string> = { "tools/call": "name", "prompts/get": "name", "resources/read": "uri" };
// What an older server answers a modern request with, when its body holds no JSON-RPC error.
const LEGACY_STATUSES = [400, 404, 405];
// A 2025 server's own requests each get a -32601 POSTed back, so one answer
// holding thousands would make desk send thousands. desk offers no
// capabilities, so an honest server sends at most a ping or two.
const MAX_SERVER_REQUESTS = 10;

export function createHttpTransport(opts: HttpOptions): McpTransport {
  let receive: (message: unknown) => void = () => {};
  // A 2025 server's Mcp-Session-Id, echoed on every request until close.
  let session: string | null = null;
  let version = "";

  function post(message: RpcMessage, options: SendOptions, token: string | null): Promise<Response> {
    const headers = requestHeaders(message, options);
    if (token !== null) headers.set("authorization", `Bearer ${token}`);
    if (session !== null) headers.set("mcp-session-id", session);
    // Every MCP reply may be large (a tool list, a page); only a call may be slow.
    const isCall = message.method === "tools/call";
    const limits = isCall ? TOOL_CALL_LIMITS : { ...TOOL_CALL_LIMITS, timeoutMs: METADATA_LIMITS.timeoutMs };
    const init = { method: "POST", headers, body: JSON.stringify(message), signal: options.signal };
    return connectorFetch(opts.url, init, { ...limits, ...opts.net });
  }

  // A 401 gets one fresh token and one retry: the call hasn't run, so nothing repeats.
  async function postWithToken(message: RpcMessage, options: SendOptions): Promise<Response> {
    const token = (await opts.token?.(opts.url)) ?? null;
    const res = await post(message, options, token);
    const mayRetry = res.status === 401 && token !== null && opts.token !== undefined;
    if (!mayRetry) return res;
    void res.body?.cancel();
    const fresh = await opts.token!(opts.url, token);
    return fresh === null ? res : post(message, options, fresh);
  }

  async function send(message: RpcMessage, options: SendOptions): Promise<void> {
    version = options.protocolVersion;
    const res = await postWithToken(message, options);
    if (res.status === 401) {
      void res.body?.cancel();
      throw new Unauthorized(res.headers.get("www-authenticate"));
    }
    const sessionId = res.headers.get("mcp-session-id");
    if (message.method === "initialize" && sessionId !== null) session = sessionId;
    if (!res.ok) return refused(res, message);
    const isRequest = typeof message.method === "string" && message.id !== undefined;
    if (!isRequest) return void res.body?.cancel();
    await readReply(res, message.id!);
  }

  // A JSON-RPC error in the body is the answer, whatever the status; without
  // one, a 400, 404 or 405 is how a server older than 2026 refuses.
  async function refused(res: Response, message: RpcMessage): Promise<void> {
    const body = parseJson(await res.text().catch(() => ""));
    const isRpcError = isObject(body) && body.jsonrpc === "2.0" && isObject(body.error);
    const isRequest = message.id !== undefined;
    // Some servers send `id: null` on these; the error is still this request's.
    if (isRpcError && isRequest) return receive({ ...body, id: message.id });
    if (LEGACY_STATUSES.includes(res.status)) throw new NotModern(`The server answered HTTP ${res.status}.`);
    throw new Error(`The server answered HTTP ${res.status}.`);
  }

  async function readReply(res: Response, id: NonNullable<RpcMessage["id"]>): Promise<void> {
    let answered = false;
    let serverRequests = 0;
    const deliver = (message: unknown) => {
      const isAnswer = isObject(message) && message.id === id && ("result" in message || "error" in message);
      if (isAnswer) answered = true;
      const isServerRequest = isObject(message) && typeof message.method === "string" && message.id !== undefined;
      if (isServerRequest) serverRequests++;
      // Thrown from inside the SSE reader too, which then cancels the body.
      if (serverRequests > MAX_SERVER_REQUESTS) throw new Error("The server sent too many requests of its own before its answer.");
      receive(message);
    };
    const type = res.headers.get("content-type") ?? "";
    if (type.startsWith("application/json")) {
      const body = parseJson(await res.text());
      if (body === undefined) throw new Error("The server's answer wasn't JSON.");
      // A 2025 server may answer with a batch.
      for (const message of Array.isArray(body) ? body : [body]) deliver(message);
    } else if (type.startsWith("text/event-stream")) {
      if (res.body) await readEvents(res.body, (data) => {
        const message = parseJson(data);
        if (message !== undefined) deliver(message);
        return answered;
      });
    } else {
      void res.body?.cancel();
      throw new Error(`The server answered with ${type.slice(0, 50) || "no content type"}, not JSON or an event stream.`);
    }
    if (!answered) throw new Error("The server ended its answer without a response.");
  }

  // A 2025 session ends with a DELETE; a modern server has none to end.
  async function close(): Promise<void> {
    if (session === null) return;
    const headers = new Headers({ "mcp-session-id": session, "mcp-protocol-version": version });
    session = null;
    const token = await opts.token?.(opts.url).catch(() => null);
    if (token) headers.set("authorization", `Bearer ${token}`);
    const res = await connectorFetch(opts.url, { method: "DELETE", headers }, { ...METADATA_LIMITS, ...opts.net }).catch(() => null);
    void res?.body?.cancel();
  }

  return {
    send,
    onMessage(handler) {
      receive = handler;
    },
    close,
  };
}

function requestHeaders(message: RpcMessage, options: SendOptions): Headers {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": options.protocolVersion,
  });
  if (message.method) headers.set("mcp-method", message.method);
  const params = isObject(message.params) ? message.params : {};
  const nameField = NAMED[message.method ?? ""];
  const target = nameField ? params[nameField] : undefined;
  if (typeof target === "string") headers.set("mcp-name", headerValue(target));
  const args = isObject(params.arguments) ? params.arguments : {};
  for (const [path, name] of Object.entries(options.headers ?? {})) {
    const text = primitiveText(valueAt(args, path));
    // [M4]: a parameter that is absent or null sends no header.
    if (text !== undefined) headers.set(`mcp-param-${name}`, headerValue(text));
  }
  return headers;
}

// The argument at a JSON pointer such as "/options/region".
function valueAt(args: Record<string, unknown>, path: string): unknown {
  let node: unknown = args;
  for (const part of path.split("/").slice(1)) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isObject(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

function primitiveText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

// [M4]'s encoding: visible ASCII, spaces and tabs go as they are; anything
// else, edge whitespace, or text that looks encoded goes as base64 of its UTF-8,
// so no value can break out of its header.
export function headerValue(text: string): string {
  const isPlain = /^[\x20-\x7e\t]*$/.test(text);
  const hasEdgeSpace = /^[ \t]|[ \t]$/.test(text);
  const looksEncoded = text.startsWith("=?base64?") && text.endsWith("?=");
  if (isPlain && !hasEdgeSpace && !looksEncoded) return text;
  return `=?base64?${Buffer.from(text, "utf8").toString("base64")}?=`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Server-Sent Events: `data:` lines gather until a blank line ends the event;
// comments (":") and other fields are skipped. onData returns true once the
// response has come, and reading stops there, closing the stream.
async function readEvents(body: ReadableStream<Uint8Array>, onData: (data: string) => boolean): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let data: string[] = [];
  const line = (text: string): boolean => {
    if (text === "") {
      const event = data.join("\n");
      data = [];
      return event !== "" && onData(event);
    }
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    if (field === "data") data.push(text.slice(colon + 1).replace(/^ /, ""));
    return false;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      // A last event without its blank line still counts.
      if (done) {
        line(pending.replace(/\r$/, ""));
        line("");
        return;
      }
      const text = decoder.decode(value, { stream: true });
      // Split only when a line ended: re-splitting one long unfinished line on
      // every small chunk would cost quadratic time on desk's one thread.
      if (!text.includes("\n")) {
        pending += text;
        continue;
      }
      const lines = (pending + text).split("\n");
      pending = lines.pop()!;
      for (const text of lines) if (line(text.replace(/\r$/, ""))) return;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
