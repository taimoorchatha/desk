// Starts the real HTTP stack on a random port, with an in-memory DB, the fake
// model and a stub reply loop, plus a signed-in client for the tests.
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createGuard, guardMigrations } from "../../src/http/guard.ts";
import { createLive } from "../../src/http/live.ts";
import { createRoutes, type Replies } from "../../src/http/routes.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate } from "../../src/store/db.ts";
import { coreMigrations } from "../../src/store/events.ts";
import type { ServerFrame } from "../../src/types.ts";

export function startDesk(opts: { signedIn?: boolean } = {}) {
  const db = new Database(":memory:", { strict: true });
  migrate(db, [...coreMigrations, ...guardMigrations]);
  const bus = createBus();
  const started: string[] = [];
  const stopped: string[] = [];
  const running = new Set<string>();
  const snapshots: ServerFrame[] = [];
  const replies: Replies = {
    start: (thread) => started.push(thread),
    stop: async (thread) => {
      stopped.push(thread);
      return running.has(thread);
    },
    isRunning: (thread) => running.has(thread),
    snapshots: () => snapshots,
  };
  // The guard needs the port before serving, so borrow a free one from a throwaway server.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  const host = `127.0.0.1:${port}`;
  const guard = createGuard({ port, db });
  const deps = {
    db,
    node: "node-test",
    clock: createClock(),
    bus,
    replies,
    guard,
    models: () => createFakeLlm([]).listModels(),
    defaults: {
      title: "New thread",
      model: "fake",
      effort: "medium" as const,
      system: "Be brief.",
      workspace: realpathSync(mkdtempSync(join(tmpdir(), "desk-ws-"))),
    },
  };
  const live = createLive(deps);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    routes: { ...createRoutes(deps), "/api/live": live.upgrade },
    websocket: live.websocket,
    fetch: () => new Response("Not found", { status: 404 }),
  });
  const token = opts.signedIn === false ? "none" : guard.redeem(guard.setupCode);
  const headers = { host, origin: `http://${host}`, cookie: `desk_session=${token}` };

  function api(path: string, body?: unknown): Promise<Response> {
    if (body === undefined) return fetch(`http://${host}${path}`, { headers });
    const post = { method: "POST", headers: { ...headers, "content-type": "application/json" } };
    return fetch(`http://${host}${path}`, { ...post, body: JSON.stringify(body) });
  }

  return { db, bus, deps, server, host, headers, api, started, stopped, running, snapshots, stop: () => server.stop(true) };
}
