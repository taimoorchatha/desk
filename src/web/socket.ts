// Keeps one WebSocket to /api/live open, reconnecting with backoff. Each
// (re)connect says which cursor the store already holds, so the server only
// replays what we missed.
import type { ClientFrame, ServerFrame } from "../types.ts";
import type { Store } from "./store.ts";

const DEFAULT_BACKOFF_MS = [500, 1000, 2000, 5000];

export function connectLive(url: string, store: Store, opts?: { backoffMs?: number[] }): { close(): void } {
  const backoffMs = opts?.backoffMs ?? DEFAULT_BACKOFF_MS;
  let failures = 0;
  let closed = false;
  let socket: WebSocket | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function open() {
    socket = new WebSocket(url);

    socket.onopen = () => {
      failures = 0;
      const hello: ClientFrame = { type: "hello", after: store.get().cursor };
      socket?.send(JSON.stringify(hello));
    };

    socket.onmessage = (message) => {
      store.apply(JSON.parse(String(message.data)) as ServerFrame);
    };

    socket.onclose = () => {
      if (closed) return;
      const delay = backoffMs[Math.min(failures, backoffMs.length - 1)] ?? 1000;
      failures += 1;
      retryTimer = setTimeout(open, delay);
    };
  }

  open();

  return {
    close() {
      closed = true;
      clearTimeout(retryTimer);
      socket?.close();
    },
  };
}
