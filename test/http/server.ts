// Starts the real HTTP stack on a random port, with an in-memory DB, the fake
// model, a temp settings file and a stub reply loop, plus a signed-in client.
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessions } from "../../src/browser/sessions.ts";
import { createBus } from "../../src/bus.ts";
import { changedSince, restore, snapshot } from "../../src/checkpoints/git.ts";
import { createGuard, guardMigrations, type Guard, type SessionTokens } from "../../src/http/guard.ts";
import { createLive } from "../../src/http/live.ts";
import { type Checkpoints, createRoutes, type HttpDeps, type Replies } from "../../src/http/routes.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createTyping } from "../../src/peers/typing.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate } from "../../src/store/db.ts";
import { coreMigrations } from "../../src/store/events.ts";
import type { ServerFrame } from "../../src/types.ts";

// What a real reply loop needs from the test server, for end-to-end tests.
export type Core = { db: Database; bus: ReturnType<typeof createBus>; clock: { tick(): string }; storeRoot: string };

// extraRoutes adds a package's routes, which get the same guard as the core's.
type StartOptions = { signedIn?: boolean; replies?: (core: Core) => Replies; extraRoutes?: (guard: Guard, deps: HttpDeps) => Record<string, any> };

// What a signed-in browser sends with every request to the desk on this port:
// its session cookie, and the page's token as a header, as desk's page does.
export function signedInHeaders(port: number, tokens: SessionTokens): Record<string, string> {
  return { cookie: `desk_session_${port}=${tokens.cookie}`, "x-desk-session": tokens.page };
}

export function startDesk(opts: StartOptions = {}) {
  const db = new Database(":memory:", { strict: true });
  migrate(db, [...coreMigrations, ...guardMigrations]);
  const bus = createBus();
  const started: string[] = [];
  const stopped: string[] = [];
  const running = new Set<string>();
  const snapshots: ServerFrame[] = [];
  // What answer() returns for each askId; any other is unknown.
  const asks: Record<string, "answered" | "closed"> = {};
  const answers: { thread: string; askId: string; decision: string }[] = [];
  const stubReplies: Replies = {
    start: (thread) => started.push(thread),
    wake: () => {},
    stop: async (thread) => {
      stopped.push(thread);
      return running.has(thread);
    },
    isRunning: (thread) => running.has(thread),
    hold: (thread) => !running.has(thread),
    release: () => {},
    untilReleased: async () => {},
    snapshots: () => snapshots,
    answer: (thread, askId, decision) => {
      answers.push({ thread, askId, decision });
      return asks[askId] ?? "unknown";
    },
  };
  // The guard needs the port before serving, so borrow a free one from a throwaway server.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  const host = `127.0.0.1:${port}`;
  const guard = createGuard({ port, db });
  // Real checkpoints, with their store in a temp folder rather than the home.
  const storeRoot = realpathSync(mkdtempSync(join(tmpdir(), "desk-ckpt-")));
  const clock = createClock();
  const replies = opts.replies ? opts.replies({ db, bus, clock, storeRoot }) : stubReplies;
  const checkpoints: Checkpoints = {
    snapshot: (workspace) => snapshot(workspace, { storeRoot }),
    changedSince: (workspace, commit) => changedSince(workspace, commit, { storeRoot }),
    restore: (workspace, commit) => restore(workspace, commit, { storeRoot }),
  };
  // Never desk's own: making it ends the leftover browsers in the owner's ~/.desk.
  const browserSessions = createSessions({ pidFile: join(storeRoot, "browser-hosts.json") });
  const deps = {
    db,
    node: "node-test",
    clock,
    bus,
    replies,
    checkpoints,
    guard,
    // A fake: the real check starts a process, and would refuse the test's own requests.
    checkPeer: async () => ({ ok: true as const, asker: "Test Browser" }),
    models: () => createFakeLlm([]).listModels(),
    // A temp home, so no test reads or writes the owner's ~/.desk/settings.json.
    settingsFile: join(realpathSync(mkdtempSync(join(tmpdir(), "desk-home-"))), "settings.json"),
    defaults: {
      title: "New thread",
      model: "fake",
      effort: "medium" as const,
      system: "Be brief.",
      workspace: realpathSync(mkdtempSync(join(tmpdir(), "desk-ws-"))),
    },
    browser: { sessions: () => browserSessions },
  };
  const typing = createTyping((thread) => replies.start(thread));
  const live = createLive({ ...deps, typing });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    routes: { ...createRoutes(deps), ...opts.extraRoutes?.(guard, deps), "/api/live": live.upgrade },
    websocket: live.websocket,
    fetch: () => new Response("Not found", { status: 404 }),
  });
  const signedIn = opts.signedIn === false ? {} : signedInHeaders(port, guard.redeem(guard.setupCode)!);
  const headers: Record<string, string> = { host, origin: `http://${host}`, ...signedIn };

  function api(path: string, body?: unknown): Promise<Response> {
    if (body === undefined) return fetch(`http://${host}${path}`, { headers });
    const post = { method: "POST", headers: { ...headers, "content-type": "application/json" } };
    return fetch(`http://${host}${path}`, { ...post, body: JSON.stringify(body) });
  }

  return { db, bus, deps, typing, server, host, headers, api, started, stopped, running, snapshots, asks, answers, storeRoot, stop: () => server.stop(true) };
}

// One request line straight down a socket, with no cookie, as only a program
// that writes its own request can send it: fetch and browsers tidy the path
// first. It is a POST from desk's own page in every other way. Returns desk's
// status line.
export async function sendRequestLine(host: string, method: string, target: string): Promise<string> {
  const body = '{"dest":"nobody@test.invalid","decision":"deny"}';
  const head = [`${method} ${target} HTTP/1.1`, `Host: ${host}`, `Origin: http://${host}`, "Content-Type: application/json", `Content-Length: ${body.length}`, "Connection: close"];
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  let answer = "";
  await Bun.connect({
    hostname: "127.0.0.1",
    port: Number(host.split(":")[1]),
    socket: {
      open: (socket) => void socket.write(`${head.join("\r\n")}\r\n\r\n${body}`),
      data: (_socket, chunk) => void (answer += chunk.toString()),
      close: () => resolve(),
    },
  });
  await closed;
  return answer.split("\r\n")[0]!;
}
