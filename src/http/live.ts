// WebSocket /api/live: replays the durable log after the client's cursor, says
// "synced", sends the replies in flight, then forwards bus frames as they come.
import type { Database } from "bun:sqlite";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { z } from "zod";
import type { Bus } from "../bus.ts";
import type { Typing } from "../peers/typing.ts";
import { eventsAfter } from "../store/events.ts";
import type { ServerFrame } from "../types.ts";
import type { Guard } from "./guard.ts";
import type { Replies } from "./routes.ts";

export type LiveDeps = { db: Database; bus: Bus; replies: Replies; guard: Guard; typing?: Typing };

// Null until the client's hello; set once the socket is subscribed to the bus.
export type LiveSocket = { unsubscribe: (() => void) | null };

const REPLAY_BATCH = 500;

const helloFrame = z.object({ type: z.literal("hello"), after: z.number().int().min(0) });
const typingFrame = z.object({ type: z.literal("typing"), thread: z.string().min(1).max(200) });

function send(ws: ServerWebSocket<LiveSocket>, frame: ServerFrame): void {
  ws.send(JSON.stringify(frame));
}

function parseFrame<T>(message: string | Buffer, schema: z.ZodType<T>): T | null {
  if (typeof message !== "string") return null;
  try {
    const result = schema.safeParse(JSON.parse(message));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function createLive(deps: LiveDeps) {
  // Bun only upgrades a request we hand it, so the guard sees the request first.
  function upgrade(req: Request, server: Server<LiveSocket>): Response | undefined {
    const refused = deps.guard.check(req, server);
    if (refused) return refused;
    const upgraded = server.upgrade(req, { data: { unsubscribe: null } });
    if (!upgraded) return new Response("Expected a WebSocket upgrade", { status: 400 });
    return undefined;
  }

  // Replay and subscribe happen in one synchronous turn: nothing can be appended
  // between the last replayed event and the subscription, so no frame is lost or doubled.
  function goLive(ws: ServerWebSocket<LiveSocket>, after: number): void {
    let cursor = after;
    while (true) {
      const batch = eventsAfter(deps.db, cursor, REPLAY_BATCH);
      for (const event of batch) send(ws, { type: "event", event });
      cursor = batch.at(-1)?.cursor ?? cursor;
      if (batch.length < REPLAY_BATCH) break;
    }
    send(ws, { type: "synced", cursor });
    for (const snapshot of deps.replies.snapshots()) send(ws, snapshot);
    ws.data.unsubscribe = deps.bus.subscribe((frame) => send(ws, frame));
  }

  const websocket: WebSocketHandler<LiveSocket> = {
    message(ws, message) {
      const typing = parseFrame(message, typingFrame);
      if (typing) {
        deps.typing?.typed(ws.data, typing.thread);
        return;
      }
      const hello = parseFrame(message, helloFrame);
      const alreadyLive = ws.data.unsubscribe !== null;
      if (!hello || alreadyLive) return;
      goLive(ws, hello.after);
    },
    close(ws) {
      ws.data.unsubscribe?.();
      deps.typing?.closed(ws.data);
    },
  };

  return { websocket, upgrade };
}
