import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { createBus } from "../../src/bus.ts";
import type { Guard } from "../../src/http/guard.ts";
import { createLive, type LiveSocket } from "../../src/http/live.ts";
import type { Replies } from "../../src/http/routes.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate } from "../../src/store/db.ts";
import { coreMigrations } from "../../src/store/events.ts";
import type { PoolState, ServerFrame } from "../../src/types.ts";

const state: PoolState = { type: "pool.state", strain: "busy", reason: "CPU is busy", deskPercent: 10, totalPercent: 80, memoryPercent: 50, commands: 1, cores: { t1: 2 } };

function liveWith(poolFrame?: () => PoolState | undefined) {
  const db = new Database(":memory:", { strict: true });
  migrate(db, coreMigrations);
  const bus = createBus();
  const session = { hash: "h", expiresAt: Infinity };
  const guard = { check: () => null, sessionOf: () => session, hasSession: () => true, onSessionsEnded: () => {} } as unknown as Guard;
  const replies = { snapshots: () => [] } as unknown as Replies;
  const live = createLive({ db, node: "n", clock: createClock(), bus, replies, guard, poolFrame });
  const sent: ServerFrame[] = [];
  const fake = { data: { replay: null, behind: false } as LiveSocket, readyState: 1, send: (text: string) => (sent.push(JSON.parse(text)), -1), getBufferedAmount: () => 0 };
  const ws = fake as unknown as ServerWebSocket<LiveSocket>;
  live.websocket.message?.(ws, JSON.stringify({ type: "hello", after: 0 }));
  return { sent, bus };
}

test("a tab that connects is given the newest pool state once it is synced", () => {
  const { sent } = liveWith(() => state);
  expect(sent.map((frame) => frame.type)).toEqual(["synced", "pool.state"]);
  expect(sent[1]).toEqual(state);
});

test("with no state yet, or no pool at all, nothing extra is sent; later states reach the tab live", () => {
  const { sent, bus } = liveWith(() => undefined);
  expect(sent.map((frame) => frame.type)).toEqual(["synced"]);
  bus.publish(state);
  expect(sent.at(-1)).toEqual(state);
});
