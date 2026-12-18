// WebSocket /api/live: replays the durable log after the client's cursor, says
// "synced", sends the replies in flight, then forwards bus frames as they come.
import type { Database } from "bun:sqlite";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { z } from "zod";
import type { Bus } from "../bus.ts";
import type { Typing } from "../peers/typing.ts";
import type { YoloSetting } from "../permissions/rules.ts";
import { eventsAfter } from "../store/events.ts";
import type { ServerFrame, StoredEvent } from "../types.ts";
import { createOpenChats } from "../yolo/open.ts";
import type { Guard } from "./guard.ts";
import { type Replies, withSecurityHeaders } from "./routes.ts";

// highWaterMark: bytes queued on a socket before the replay waits for Bun's drain.
// now and after are the clock and timer behind a socket's expiry (after also
// behind YOLO's grace period); tests pass fakes.
// node, clock and yoloSetting are for the open-chats tracker, which turns
// YOLO off in a chat no tab shows.
export type LiveDeps = {
  db: Database;
  node: string;
  clock: { tick(): string };
  bus: Bus;
  yoloSetting?: () => YoloSetting;
  replies: Replies;
  guard: Guard;
  typing?: Typing;
  // The newest pool.state frame, which a socket is given as it goes live
  poolFrame?: () => ServerFrame | undefined;
  highWaterMark?: number;
  now?: () => number;
  after?: (ms: number, run: () => void) => () => void; // returns its cancel
};

// A replay under way: the last event sent, and the batch it came from. The
// batch is kept so a replay that waits for drain never reads a row twice. A
// redaction landing meanwhile is still honoured: its event.redacted comes later
// in the same replay, and the browser blanks its copy.
type Replay = { cursor: number; batch: StoredEvent[]; next: number };

// replay is null before the hello and once live. behind marks a live socket
// that skipped deltas and is owed snapshots at drain. session is the hash of
// the token the socket was opened with, and expiresAt is when that session ends.
export type LiveSocket = { replay: Replay | null; behind: boolean; session: string; expiresAt: number; stopExpiryTimer?: () => void };

const REPLAY_BATCH = 500;
const HIGH_WATER_MARK = 1024 * 1024;
const OPEN = 1;
// 1013 is "try again later": the client reconnects from its cursor.
const TRY_AGAIN_LATER = 1013;
// The session ended: the client asks /api/status again and shows the sign-in page.
const SIGNED_OUT = 4401;
const DAY_MS = 24 * 60 * 60 * 1000;

function realTimer(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}

const helloFrame = z.object({ type: z.literal("hello"), after: z.number().int().min(0) });
const typingFrame = z.object({ type: z.literal("typing"), thread: z.string().min(1).max(200) });
// A pane holds any number of chat tabs, and every one counts as shown, so the
// cap sits far above what a tab holds. A frame at the cap is about 36 KB of
// ids, each checked by one primary-key read.
const openFrame = z.object({ type: z.literal("open"), threads: z.array(z.string().min(1).max(200)).max(1000) });

// Bun returns 0 when it drops a frame. A gap in the stream would hide history
// until the next page load, so the socket closes and the client replays instead.
function sendText(ws: ServerWebSocket<LiveSocket>, text: string): void {
  const sent = ws.send(text);
  if (sent === 0) ws.close(TRY_AGAIN_LATER, "Fell behind");
}

function send(ws: ServerWebSocket<LiveSocket>, frame: ServerFrame): void {
  sendText(ws, JSON.stringify(frame));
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
  const highWaterMark = deps.highWaterMark ?? HIGH_WATER_MARK;
  const now = deps.now ?? Date.now;
  const after = deps.after ?? realTimer;
  const openChats = createOpenChats({ db: deps.db, node: deps.node, clock: deps.clock, bus: deps.bus, setting: deps.yoloSetting, after });
  // Every open socket, replaying or live, so a sign-out or a revoke reaches it.
  const openSockets = new Set<ServerWebSocket<LiveSocket>>();
  deps.guard.onSessionsEnded((hashes) => {
    const ended = [...openSockets].filter((ws) => hashes.includes(ws.data.session));
    for (const ws of ended) ws.close(SIGNED_OUT, "Signed out");
  });
  // One bus subscription serves every live socket, so each frame is encoded
  // once however many tabs are open. It exists only while a socket is live.
  const liveSockets = new Set<ServerWebSocket<LiveSocket>>();
  let unsubscribe: (() => void) | null = null;

  // Bun only upgrades a request we hand it, so the guard sees the request first.
  function upgrade(req: Request, server: Server<LiveSocket>): Response | undefined {
    const refused = deps.guard.check(req, server);
    if (refused) return withSecurityHeaders(refused);
    const session = deps.guard.sessionOf(req);
    if (!session) return withSecurityHeaders(new Response("Unauthorized", { status: 401 }));
    const data = { replay: null, behind: false, session: session.hash, expiresAt: session.expiresAt };
    const upgraded = server.upgrade(req, { data });
    if (!upgraded) return withSecurityHeaders(new Response("Expected a WebSocket upgrade", { status: 400 }));
    return undefined;
  }

  // The guard checks expiry only when a request arrives, and a live socket
  // makes none after its upgrade. A timer can't wait 30 days: a delay over
  // 2^31-1 ms (about 24.8 days) fires at once, and the socket would reconnect
  // in a loop. So this waits at most a day, then looks again.
  function watchExpiry(ws: ServerWebSocket<LiveSocket>): void {
    const msLeft = ws.data.expiresAt - now();
    if (msLeft <= 0) return ws.close(SIGNED_OUT, "Session expired");
    ws.data.stopExpiryTimer = after(Math.min(msLeft, DAY_MS), () => watchExpiry(ws));
  }

  // Sends the log after the socket's cursor until it ends or the socket backs
  // up; Bun's drain calls it again.
  function pump(ws: ServerWebSocket<LiveSocket>): void {
    const replay = ws.data.replay;
    if (replay === null) return;
    while (ws.readyState === OPEN) {
      if (ws.getBufferedAmount() > highWaterMark) return;
      if (replay.next === replay.batch.length) {
        replay.batch = eventsAfter(deps.db, replay.cursor, REPLAY_BATCH);
        replay.next = 0;
      }
      const event = replay.batch[replay.next];
      if (!event) return goLive(ws, replay.cursor);
      replay.next += 1;
      replay.cursor = event.cursor;
      send(ws, { type: "event", event });
    }
  }

  // Called in the same synchronous turn as the replay's last read: nothing can be
  // appended between the last replayed event and the subscription, so no frame
  // is lost or doubled.
  function goLive(ws: ServerWebSocket<LiveSocket>, cursor: number): void {
    ws.data.replay = null;
    send(ws, { type: "synced", cursor });
    for (const snapshot of deps.replies.snapshots()) send(ws, snapshot);
    const pool = deps.poolFrame?.();
    if (pool) send(ws, pool);
    // A dropped frame above has already closed the socket and run its close handler.
    if (ws.readyState !== OPEN) return;
    liveSockets.add(ws);
    if (unsubscribe === null) unsubscribe = deps.bus.subscribe(broadcast);
  }

  function leave(ws: ServerWebSocket<LiveSocket>): void {
    liveSockets.delete(ws);
    if (liveSockets.size > 0 || unsubscribe === null) return;
    unsubscribe();
    unsubscribe = null;
  }

  // Closing runs the close handler at once, and that can publish again (a typing
  // lapse wakes a held message). Inside the loop, that newer event would reach
  // the remaining tabs first, so dropped sockets leave at once and close after.
  function broadcast(frame: ServerFrame): void {
    const text = JSON.stringify(frame);
    const isDelta = frame.type === "live.text";
    const dropped: ServerWebSocket<LiveSocket>[] = [];
    for (const ws of liveSockets) {
      if (isDelta && skipsDeltas(ws)) continue;
      if (ws.send(text) !== 0) continue;
      liveSockets.delete(ws);
      dropped.push(ws);
    }
    for (const ws of dropped) ws.close(TRY_AGAIN_LATER, "Fell behind");
  }

  // A socket over the high-water mark gets no deltas until drain, so a slow
  // tab never queues a stream it can't keep up with. Durable events and every
  // other frame still go, in order.
  function skipsDeltas(ws: ServerWebSocket<LiveSocket>): boolean {
    if (ws.getBufferedAmount() > highWaterMark) ws.data.behind = true;
    return ws.data.behind;
  }

  // At drain, a socket that skipped deltas gets one snapshot per running reply,
  // which holds the text it missed; deltas resume after it.
  function catchUp(ws: ServerWebSocket<LiveSocket>): void {
    const isBackedUp = ws.getBufferedAmount() > highWaterMark;
    if (!ws.data.behind || isBackedUp) return;
    ws.data.behind = false;
    for (const snapshot of deps.replies.snapshots()) send(ws, snapshot);
  }

  const websocket: WebSocketHandler<LiveSocket> = {
    // The backstop: should a socket still pass 16 MB queued, Bun closes it
    // rather than drop frames silently.
    backpressureLimit: 16 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    // The guard passed the session before the upgrade. A revoke between then
    // and now found no socket to close, so the session is looked up once more.
    open(ws) {
      if (!deps.guard.hasSession(ws.data.session)) return ws.close(SIGNED_OUT, "Signed out");
      openSockets.add(ws);
      watchExpiry(ws);
    },
    message(ws, message) {
      const typing = parseFrame(message, typingFrame);
      if (typing) {
        deps.typing?.typed(ws.data, typing.thread);
        return;
      }
      const open = parseFrame(message, openFrame);
      if (open) return openChats.shown(ws.data, open.threads);
      const hello = parseFrame(message, helloFrame);
      const alreadyStarted = ws.data.replay !== null || liveSockets.has(ws);
      if (!hello || alreadyStarted) return;
      ws.data.replay = { cursor: hello.after, batch: [], next: 0 };
      pump(ws);
    },
    // One handler for both kinds of wait: a replay continues, a live socket catches up.
    drain(ws) {
      if (ws.data.replay !== null) return pump(ws);
      catchUp(ws);
    },
    close(ws) {
      openSockets.delete(ws);
      ws.data.stopExpiryTimer?.();
      leave(ws);
      deps.typing?.closed(ws.data);
      openChats.closed(ws.data);
    },
  };

  return { websocket, upgrade };
}
