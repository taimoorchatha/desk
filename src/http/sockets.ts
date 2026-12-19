// The server's one WebSocket handler (docs/spec/terminal.md, decision 3). Bun
// allows one per Bun.serve, so the live socket and every terminal's socket
// share it, told apart by ws.data.kind, and each callback goes to that kind's
// handler. What every socket shares lives here: Bun's per-server limits, and
// the watch that closes a socket when its session expires.
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { LiveSocket } from "./live.ts";
import type { TerminalSocketData } from "./terminals.ts";

export type SocketData = LiveSocket | TerminalSocketData;

// now and after are the clock and timer behind the expiry watch; tests pass fakes.
export type SocketsDeps = {
  live: WebSocketHandler<LiveSocket>;
  terminal: WebSocketHandler<TerminalSocketData>;
  now?: () => number;
  after?: (ms: number, run: () => void) => () => void; // returns its cancel
};

const OPEN = 1;
// The session ended: the page asks /api/status again and shows the sign-in page.
const SIGNED_OUT = 4401;
const DAY_MS = 24 * 60 * 60 * 1000;
// The page's largest frame is the live socket's open frame, about 36 KB at its
// cap; a terminal's are at most 64 KB. Bun's default would take 16 MB.
const MAX_FRAME_BYTES = 128 * 1024;

function realTimer(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}

export function createSockets(deps: SocketsDeps): WebSocketHandler<SocketData> {
  const now = deps.now ?? Date.now;
  const after = deps.after ?? realTimer;
  const stopExpiryTimers = new Map<ServerWebSocket<SocketData>, () => void>();

  // ws.data.kind says which handler's socket it is; Bun's types can't follow that.
  const asLive = (ws: ServerWebSocket<SocketData>) => ws as ServerWebSocket<LiveSocket>;
  const asTerminal = (ws: ServerWebSocket<SocketData>) => ws as ServerWebSocket<TerminalSocketData>;

  // The guard checks expiry only when a request arrives, and a socket makes
  // none after its upgrade. A timer can't wait 30 days: a delay over
  // 2^31-1 ms (about 24.8 days) fires at once, and the socket would reconnect
  // in a loop. So this waits at most a day, then looks again.
  function watchExpiry(ws: ServerWebSocket<SocketData>): void {
    const msLeft = ws.data.expiresAt - now();
    if (msLeft <= 0) return ws.close(SIGNED_OUT, "Session expired");
    stopExpiryTimers.set(ws, after(Math.min(msLeft, DAY_MS), () => watchExpiry(ws)));
  }

  return {
    maxPayloadLength: MAX_FRAME_BYTES,
    // The backstop: should a socket still pass 16 MB queued, Bun closes it
    // rather than drop frames silently.
    backpressureLimit: 16 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws) {
      if (ws.data.kind === "terminal") deps.terminal.open?.(asTerminal(ws));
      else deps.live.open?.(asLive(ws));
      // A kind's open may refuse the socket (signed out, or no such terminal),
      // and Bun runs its close handler at once, so there is nothing to watch.
      if (ws.readyState !== OPEN) return;
      watchExpiry(ws);
    },
    message(ws, message) {
      if (ws.data.kind === "terminal") return deps.terminal.message?.(asTerminal(ws), message);
      deps.live.message?.(asLive(ws), message);
    },
    drain(ws) {
      if (ws.data.kind === "terminal") return deps.terminal.drain?.(asTerminal(ws));
      deps.live.drain?.(asLive(ws));
    },
    close(ws, code, reason) {
      stopExpiryTimers.get(ws)?.();
      stopExpiryTimers.delete(ws);
      if (ws.data.kind === "terminal") return deps.terminal.close?.(asTerminal(ws), code, reason);
      deps.live.close?.(asLive(ws), code, reason);
    },
  };
}
