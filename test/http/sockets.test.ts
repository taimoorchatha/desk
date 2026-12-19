// The server's one WebSocket handler: each socket reaches its own kind's
// handler, every socket closes when its session expires, and a terminal's
// socket sits beside the live one without slowing it (docs/spec/terminal.md,
// TMF). Terminals run the fake shell only, never the owner's.
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createGuard, guardMigrations } from "../../src/http/guard.ts";
import { createLive } from "../../src/http/live.ts";
import type { Replies } from "../../src/http/routes.ts";
import { createSockets, type SocketData } from "../../src/http/sockets.ts";
import { createTerminalRoutes } from "../../src/http/terminals.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate } from "../../src/store/db.ts";
import { appendEvent, coreMigrations } from "../../src/store/events.ts";
import { freePort, signIn, startDesk as startRealDesk, tempHome } from "../cli/run.ts";

// Each fake shell is a Bun process, which takes seconds on a loaded machine.
setDefaultTimeout(30_000);
const FAKE = [process.execPath, join(import.meta.dir, "../terminal/fake-shell.ts")];
const DAY_MS = 24 * 60 * 60 * 1000;
// Not under tmpdir(), for the reason test/terminal/pty.test.ts gives.
const root = realpathSync(mkdtempSync("/tmp/desk-sockets-"));
const savedHome = process.env.HOME;
beforeAll(() => (process.env.HOME = root));
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

// ---------- The dispatcher on its own, with fake handlers and a fake clock ----------

type Kind = SocketData["kind"];

function fakeSockets() {
  let now = Date.parse("2026-12-01T10:00:00.000Z");
  const timers: { at: number; ms: number; run: () => void; done: boolean }[] = [];
  const after = (ms: number, run: () => void) => {
    const timer = { at: now + ms, ms, run, done: false };
    timers.push(timer);
    return () => void (timer.done = true);
  };
  const calls: string[] = [];
  // refuseOpen: the kind's open closes the socket, as a signed-out one is.
  let refuseOpen = false;
  function recorder(kind: Kind): WebSocketHandler<any> {
    return {
      open: (ws) => {
        calls.push(`${kind}.open`);
        if (refuseOpen) ws.close(4401, "Signed out");
      },
      message: (_ws, message) => void calls.push(`${kind}.message ${message}`),
      drain: () => void calls.push(`${kind}.drain`),
      close: (_ws, code) => void calls.push(`${kind}.close ${code}`),
    };
  }
  const sockets = createSockets({ live: recorder("live"), terminal: recorder("terminal"), now: () => now, after });

  function socket(kind: Kind, expiresAt = now + 30 * DAY_MS) {
    const fake = {
      data: { kind, expiresAt } as SocketData,
      readyState: 1,
      closedWith: 0,
      close(code: number) {
        if (fake.readyState === 3) return;
        fake.readyState = 3;
        fake.closedWith = code;
        sockets.close?.(ws, code, "");
      },
    };
    const ws = fake as unknown as ServerWebSocket<SocketData>;
    return { fake, open: () => sockets.open?.(ws), say: (text: string) => sockets.message?.(ws, text), drain: () => sockets.drain?.(ws) };
  }

  // Moves the clock, then runs each timer that came due, as the runtime would.
  function advance(ms: number) {
    now += ms;
    const isDue = (timer: (typeof timers)[number]) => !timer.done && timer.at <= now;
    for (let due = timers.find(isDue); due; due = timers.find(isDue)) {
      due.done = true;
      due.run();
    }
  }

  return { sockets, calls, timers, socket, advance, refuse: () => (refuseOpen = true), now: () => now };
}

test("each callback reaches only the handler of its socket's kind", () => {
  const desk = fakeSockets();
  const [live, terminal] = [desk.socket("live"), desk.socket("terminal")];
  live.open();
  terminal.open();
  live.say("a");
  terminal.say("b");
  terminal.drain();
  live.drain();
  terminal.fake.close(1000);
  live.fake.close(1001);
  expect(desk.calls).toEqual(["live.open", "terminal.open", "live.message a", "terminal.message b", "terminal.drain", "live.drain", "terminal.close 1000", "live.close 1001"]);
});

// The page's largest frame is about 64 KB; Bun's default would take 16 MB.
test("every socket on the server shares one frame cap and one backpressure backstop", () => {
  const { sockets } = fakeSockets();
  expect(sockets.maxPayloadLength).toBe(128 * 1024);
  expect(sockets.backpressureLimit).toBe(16 * 1024 * 1024);
  expect(sockets.closeOnBackpressureLimit).toBe(true);
});

// A timer set for the whole 30 days would fire at once (delays over 2^31-1 ms
// do), and the browser would reconnect in a loop.
for (const kind of ["live", "terminal"] as const) {
  test(`a ${kind} socket opened with 30 days left outlives its first timer and closes when the session ends`, () => {
    const desk = fakeSockets();
    const s = desk.socket(kind);
    s.open();
    expect(desk.timers.map((timer) => timer.ms)).toEqual([DAY_MS]);
    for (let day = 1; day <= 29; day++) desk.advance(DAY_MS);
    expect(desk.timers).toHaveLength(30);
    desk.advance(DAY_MS - 1);
    expect(s.fake.closedWith).toBe(0);
    desk.advance(1);
    expect(s.fake.closedWith).toBe(4401);
    expect(desk.calls.at(-1)).toBe(`${kind}.close 4401`);
    expect(Math.max(...desk.timers.map((timer) => timer.ms))).toBe(DAY_MS);
  });
}

test("a socket that closes takes its expiry timer with it, and one already expired closes at open", () => {
  const desk = fakeSockets();
  const s = desk.socket("terminal");
  s.open();
  s.fake.close(1000);
  expect(desk.timers.map((timer) => timer.done)).toEqual([true]);

  const expired = desk.socket("terminal", desk.now());
  expired.open();
  expect(expired.fake.closedWith).toBe(4401);
  expect(desk.timers).toHaveLength(1);
});

// Bun runs the close handler inside ws.close, so a timer set after a refused
// open would never be stopped.
test("a socket its handler refuses at open gets no expiry timer", () => {
  const desk = fakeSockets();
  desk.refuse();
  const s = desk.socket("terminal");
  s.open();
  expect(s.fake.closedWith).toBe(4401);
  expect(desk.timers).toHaveLength(0);
});

// ---------- The live socket and a terminal's on one real server ----------

function startDesk() {
  const home = realpathSync(mkdtempSync(join(root, "home-")));
  const permissionsFile = join(home, "permissions.json");
  writeFileSync(permissionsFile, JSON.stringify({ rules: [], terminal: { on: true } }));
  const db = new Database(":memory:", { strict: true });
  migrate(db, [...coreMigrations, ...guardMigrations]);
  // The guard needs the port before serving, so borrow a free one from a throwaway server.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  const guard = createGuard({ port, db });
  const bus = createBus();
  const clock = createClock();
  const replies = { snapshots: () => [] } as unknown as Replies;
  const live = createLive({ db, node: "node-test", clock, bus, replies, guard });
  const terminals = createTerminalRoutes({ argv: () => FAKE, log: () => {}, isDev: false, guard, defaults: { workspace: home }, permissionsFile });
  // As serve.ts wires them. Each upgrade names its own kind of socket data,
  // which Bun's types can't join into one server's.
  const routes: Record<string, any> = { ...terminals.routes, "/api/live": live.upgrade };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    routes,
    websocket: createSockets({ live: live.websocket, terminal: terminals.websocket }),
    fetch: () => new Response("Not found", { status: 404 }),
  });
  const host = `127.0.0.1:${port}`;
  const tokens = guard.redeem(guard.newSetupCode())!;
  const headers: Record<string, string> = { host, origin: `http://${host}`, cookie: `desk_session_${port}=${tokens.cookie}`, "x-desk-session": tokens.page };
  async function newTerminal(): Promise<string> {
    const body = JSON.stringify({ cols: 80, rows: 24 });
    const res = await fetch(`http://${host}/api/terminals`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body });
    expect(res.status).toBe(200);
    return (await res.json()).id;
  }
  const publish = () => {
    const event = appendEvent(db, "node-test", clock, { thread: "t1", type: "note", data: "x" });
    bus.publish({ type: "event", event });
    return event.cursor;
  };
  return { guard, server, host, headers, newTerminal, publish };
}

type Desk = ReturnType<typeof startDesk>;
let desk: Desk | undefined;
afterEach(() => {
  // Ends every terminal, and with it every fake shell.
  desk?.guard.revoke("all");
  desk?.server.stop(true);
  desk = undefined;
});

const UPGRADE = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };

// The page's side of a socket: text frames parsed, binary frames counted.
async function openSocket(d: { host: string; headers: Record<string, string> }, path: string) {
  // Bun's WebSocket accepts headers; its types only describe the browser constructor.
  const ws = new WebSocket(`ws://${d.host}${path}`, { headers: d.headers } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const page = { ws, texts: [] as any[], bytes: 0, closed: undefined as number | undefined, onBinary: (_size: number) => {} };
  ws.onmessage = (e) => {
    if (typeof e.data === "string") return void page.texts.push(JSON.parse(e.data));
    const size = (e.data as ArrayBuffer).byteLength;
    page.bytes += size;
    page.onBinary(size);
  };
  ws.onclose = (e) => (page.closed = e.code);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  return page;
}

async function waitFor(isDone: () => boolean, what: string) {
  const deadline = Date.now() + 25_000;
  while (!isDone()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

test("a terminal socket with no session, a foreign Origin or a foreign Host is refused", async () => {
  desk = startDesk();
  const id = await desk.newTerminal();
  const { cookie, "x-desk-session": _token, ...signedOut } = desk.headers;
  const strangers = [
    { headers: signedOut, status: 401 },
    { headers: { ...desk.headers, origin: "http://evil.example" }, status: 403 },
    { headers: { ...desk.headers, host: "evil.example" }, status: 421 },
  ];
  for (const { headers, status } of strangers) {
    const upgrade = await fetch(`http://${desk.host}/api/terminals/${id}/socket`, { headers: { ...headers, ...UPGRADE } });
    expect(upgrade.status).toBe(status);
  }
  const page = await openSocket(desk, `/api/terminals/${id}/socket`);
  await waitFor(() => page.texts.some((frame) => frame.type === "ready"), "ready");
});

test("a frame over 128 KB closes the live socket with 1009", async () => {
  desk = startDesk();
  const live = await openSocket(desk, "/api/live");
  live.ws.send(JSON.stringify({ type: "open", threads: ["x".repeat(130 * 1024)] }));
  await waitFor(() => live.closed !== undefined, "the live socket to close");
  expect(live.closed).toBe(1009);
});

// Decision 3: on separate sockets a flood can't queue in front of a chat's
// next event, nor close the live socket and make every chat replay.
test("the live socket still works beside a flooding terminal socket", async () => {
  desk = startDesk();
  const live = await openSocket(desk, "/api/live");
  live.ws.send(JSON.stringify({ type: "hello", after: 0 }));
  await waitFor(() => live.texts.some((frame) => frame.type === "synced"), "synced");

  const id = await desk.newTerminal();
  const terminal = await openSocket(desk, `/api/terminals/${id}/socket`);
  // A page that keeps up: it acknowledges every frame it is sent.
  terminal.onBinary = (size) => terminal.ws.send(JSON.stringify({ type: "ack", bytes: size }));
  await waitFor(() => terminal.texts.some((frame) => frame.type === "ready"), "ready");
  terminal.ws.send(new TextEncoder().encode("flood 200000000\r"));
  await waitFor(() => terminal.bytes > 2 << 20, "the flood to start");

  const delays: number[] = [];
  let bytesAtFirst = 0;
  for (let i = 0; i < 10; i++) {
    const sentAt = performance.now();
    const cursor = desk.publish();
    await waitFor(() => live.texts.some((frame) => frame.type === "event" && frame.event.cursor === cursor), `event ${cursor}`);
    delays.push(performance.now() - sentAt);
    if (i === 0) bytesAtFirst = terminal.bytes;
  }
  // The terminal was still flooding while every event arrived.
  expect(terminal.bytes).toBeGreaterThan(bytesAtFirst);
  expect(terminal.closed).toBeUndefined();
  expect(live.closed).toBeUndefined();
  // Generous for a loaded machine; a chat behind the flood would wait for all of it.
  expect(Math.max(...delays)).toBeLessThan(2000);
});

// serve.ts itself: the terminal's routes are served beside the live socket,
// and are off until the owner switches them on.
test("a real desk serves the terminal's routes, off by default, and the live socket beside them", async () => {
  const { base, env } = tempHome();
  const port = freePort();
  const { proc, setupUrl } = await startRealDesk(["--port", String(port)], env);
  try {
    const host = `127.0.0.1:${port}`;
    const headers = { host, origin: `http://${host}`, ...(await signIn(setupUrl)) };
    const off = "The terminal is off. Turn it on in Settings, Terminal.";
    const list = await fetch(`http://${host}/api/terminals`, { headers });
    expect([list.status, await list.text()]).toEqual([403, off]);
    const upgrade = await fetch(`http://${host}/api/terminals/${"a".repeat(32)}/socket`, { headers: { ...headers, ...UPGRADE } });
    expect(upgrade.status).toBe(403);

    const live = await openSocket({ host, headers }, "/api/live");
    live.ws.send(JSON.stringify({ type: "hello", after: 0 }));
    await waitFor(() => live.texts.some((frame) => frame.type === "synced"), "synced");
    live.ws.close();
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(base, { recursive: true, force: true });
  }
});
