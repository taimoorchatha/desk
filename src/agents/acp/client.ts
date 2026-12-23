// A JSON-RPC 2.0 client over a line stream, as ACP uses between desk and an
// agent program (docs/spec/acp.md, decision 1). It knows nothing of ACP's
// methods: the caller sends requests, and answers the agent's with `requests`.
// Pure apart from the two streams it is given.
const NOISE_KEPT = 5;
const MAX_LINE_CHARS = 32 * 1024 * 1024;
// Bun's JSON.stringify takes seconds on arrays nested about 27,000 deep, and
// every value that gets past this client is stringified by desk on its event loop.
const MAX_NESTING = 64;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

export class AcpError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "AcpError";
  }
}

export type AcpClientOptions = {
  input: ReadableStream<Uint8Array>; // the agent's stdout
  output: { write(text: string): unknown }; // the agent's stdin
  // The agent's requests to desk, by method. A method not listed gets -32601.
  // A handler may throw an AcpError to answer with its own code.
  requests?: Record<string, (params: unknown) => Promise<unknown> | unknown>;
  // The agent's notifications. An unknown one is the caller's to ignore.
  onNotification?: (method: string, params: unknown) => void;
};

export type AcpClient = {
  request(method: string, params?: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  // Resolves once every request the agent has sent so far is answered and
  // the answer written, so a message sent after it reaches the agent after them.
  answered(): Promise<void>;
  // Resolves when the agent's output ends; every open request has failed by then.
  closed: Promise<void>;
  // The last few lines the agent printed that were not JSON-RPC (Kiro logs to stdout).
  noise(): string[];
};

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };

export function createAcpClient(options: AcpClientOptions): AcpClient {
  const pending = new Map<number, Pending>();
  // The agent's requests still being answered.
  const answering = new Set<Promise<void>>();
  const noise: string[] = [];
  let nextId = 1;
  let ended = false;

  function send(message: object): void {
    const written = options.output.write(`${JSON.stringify(message)}\n`);
    // Bun's pipe does not throw when the agent's stdin is gone: it rejects a promise,
    // and an unhandled rejection ends desk's process.
    if (written instanceof Promise) written.catch(() => failAll("the agent exited"));
  }

  function failAll(reason: string): void {
    ended = true;
    for (const waiting of pending.values()) waiting.reject(new Error(reason));
    pending.clear();
  }

  function request(method: string, params?: unknown): Promise<unknown> {
    if (ended) return Promise.reject(new Error("the agent exited"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        pending.delete(id);
        reject(new Error("the agent exited", { cause: err }));
      }
    });
  }

  function notify(method: string, params?: unknown): void {
    if (ended) return;
    try {
      send({ jsonrpc: "2.0", method, params });
    } catch {
      // The agent's output ending tells the caller it is gone.
    }
  }

  function settle(message: Message): void {
    const waiting = pending.get(message.id as number);
    if (!waiting) return;
    pending.delete(message.id as number);
    // Some JSON-RPC libraries send `error: null` beside a result.
    if (!isObject(message.error)) return waiting.resolve(message.result);
    const { code, message: text, data } = message.error as { code?: unknown; message?: unknown; data?: unknown };
    waiting.reject(new AcpError(typeof code === "number" ? code : INTERNAL_ERROR, String(text ?? "error"), data));
  }

  async function answer(message: Message, method: string): Promise<void> {
    const requests = options.requests ?? {};
    // Own entries only: the agent chooses the method, and `constructor` is not a handler.
    if (!Object.hasOwn(requests, method)) return reply({ id: message.id, error: { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` } });
    try {
      reply({ id: message.id, result: (await requests[method]!(message.params)) ?? null });
    } catch (err) {
      const code = err instanceof AcpError ? err.code : INTERNAL_ERROR;
      const text = err instanceof Error ? err.message : String(err);
      reply({ id: message.id, error: { code, message: text } });
    }
  }

  function reply(body: object): void {
    try {
      send({ jsonrpc: "2.0", ...body });
    } catch {
      // The agent is gone; its exit fails the open requests.
    }
  }

  function addNoise(line: string): void {
    if (line.trim() === "") return;
    noise.push(line.slice(0, 500));
    if (noise.length > NOISE_KEPT) noise.shift();
  }

  // One bad line, or a handler that throws on it, must not end the read loop.
  function receive(line: string): void {
    try {
      receiveLine(line);
    } catch {
      addNoise(line);
    }
  }

  function receiveLine(line: string): void {
    const message = parse(line);
    if (!message) return addNoise(line);
    if (typeof message.method !== "string") return settle(message);
    const hasId = message.id !== undefined && message.id !== null;
    if (hasId) {
      const answered = answer(message, message.method);
      answering.add(answered);
      void answered.then(() => answering.delete(answered));
    } else options.onNotification?.(message.method, message.params);
  }

  // A line is kept as pieces and the newline is searched for in each new chunk
  // only, so a long line costs no more per chunk than a short one.
  async function readLines(): Promise<void> {
    const decoder = new TextDecoder();
    let pieces: string[] = [];
    let size = 0;
    let isDropping = false;

    function keep(piece: string): void {
      if (isDropping) return;
      pieces.push(piece);
      size += piece.length;
      if (size <= MAX_LINE_CHARS) return;
      pieces = [];
      size = 0;
      isDropping = true;
      addNoise("a line over 32 MB was dropped");
    }

    function endLine(lastPiece: string): void {
      keep(lastPiece);
      const wasDropped = isDropping;
      const line = pieces.join("");
      pieces = [];
      size = 0;
      isDropping = false;
      if (!wasDropped) receive(line);
    }

    function feed(text: string): void {
      let start = 0;
      for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
        endLine(text.slice(start, newline));
        start = newline + 1;
      }
      keep(text.slice(start));
    }

    try {
      for await (const chunk of options.input) feed(decoder.decode(chunk, { stream: true }));
      keep(decoder.decode());
      if (size > 0) receive(pieces.join(""));
    } catch {
      // A broken pipe ends the stream the same way an exit does.
    }
    failAll("the agent exited");
  }

  async function answered(): Promise<void> {
    await Promise.all(answering);
  }

  return { request, notify, answered, closed: readLines(), noise: () => [...noise] };
}

const isObject = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value);

function parse(line: string): Message | undefined {
  if (isNestedTooDeep(line)) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    // A JSON log line from the agent is not a message unless it says it is one.
    const isRpc = isObject(value) && (value as Message).jsonrpc === "2.0";
    return isRpc ? (value as Message) : undefined;
  } catch {
    return undefined;
  }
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
