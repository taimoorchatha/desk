// JSON-RPC 2.0 for desk's MCP client (docs/spec/connectors.md, decision 2):
// ids, the requests waiting for an answer, timeouts and error objects.
// No I/O: the caller sends the messages made here and hands in what arrives.
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

export type RpcMessage = {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

// An error object the server answered with.
export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "RpcError";
  }
}

// A request the server didn't answer in time.
export class RpcTimeout extends Error {
  constructor(method: string, ms: number) {
    super(`${method} got no answer in ${Math.ceil(ms / 1000)} s`);
    this.name = "RpcTimeout";
  }
}

export type RpcRequest = {
  message: RpcMessage;
  answer: Promise<unknown>;
  // Ends the wait with this error, such as when sending failed or Stop was pressed.
  fail(error: Error): void;
};

export type Rpc = {
  request(method: string, params: unknown, timeoutMs: number): RpcRequest;
  notification(method: string, params?: unknown): RpcMessage;
  // Settles the request an answer is for. Returns the reply to send back when
  // the server asked desk something: desk declares no capabilities, so every
  // such request gets -32601.
  receive(message: unknown): RpcMessage | undefined;
  failAll(error: Error): void;
};

type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

export function createRpc(): Rpc {
  const pending = new Map<number, Pending>();
  let nextId = 1;

  function take(id: number): Pending | undefined {
    const waiting = pending.get(id);
    if (!waiting) return undefined;
    pending.delete(id);
    clearTimeout(waiting.timer);
    return waiting;
  }

  function request(method: string, params: unknown, timeoutMs: number): RpcRequest {
    const id = nextId++;
    const message: RpcMessage = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;
    const answer = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => take(id)?.reject(new RpcTimeout(method, timeoutMs)), timeoutMs);
      pending.set(id, { resolve, reject, timer });
    });
    return { message, answer, fail: (error) => take(id)?.reject(error) };
  }

  function notification(method: string, params?: unknown): RpcMessage {
    const message: RpcMessage = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    return message;
  }

  function receive(value: unknown): RpcMessage | undefined {
    if (!isObject(value) || value.jsonrpc !== "2.0") return undefined;
    const message = value as RpcMessage;
    const hasId = message.id !== undefined && message.id !== null;
    const isRequest = typeof message.method === "string" && hasId;
    if (isRequest) {
      const error = { code: METHOD_NOT_FOUND, message: `Method not found: ${message.method!.slice(0, 100)}` };
      return { jsonrpc: "2.0", id: message.id, error };
    }
    // Notifications carry nothing desk subscribed to, so they are dropped.
    if (typeof message.method === "string" || typeof message.id !== "number") return undefined;
    const waiting = take(message.id);
    if (!waiting) return undefined;
    // Some JSON-RPC libraries send `error: null` beside a result.
    if (isObject(message.error)) waiting.reject(toRpcError(message.error));
    else waiting.resolve(message.result);
    return undefined;
  }

  function failAll(error: Error): void {
    for (const id of [...pending.keys()]) take(id)?.reject(error);
  }

  return { request, notification, receive, failAll };
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toRpcError(error: Record<string, unknown>): RpcError {
  const code = typeof error.code === "number" ? error.code : INTERNAL_ERROR;
  const message = typeof error.message === "string" ? error.message : "error";
  return new RpcError(code, message, error.data);
}
