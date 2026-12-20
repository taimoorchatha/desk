// The terminal's routes and socket, on the fake shell only, never the owner's
// own (docs/spec/terminal.md, "Tests"), behind a real guard on a real port.
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createGuard, guardMigrations, type Guard } from "../../src/http/guard.ts";
import { createTerminalRoutes, fakeShell, type TerminalRouteDeps } from "../../src/http/terminals.ts";
import type { PtyEvents } from "../../src/terminal/pty.ts";
import { migrate } from "../../src/store/db.ts";
import { coreMigrations } from "../../src/store/events.ts";

// Each fake shell is a Bun process, which takes seconds on a loaded machine.
setDefaultTimeout(30_000);
const FAKE = [process.execPath, join(import.meta.dir, "../terminal/fake-shell.ts")];
// Not under tmpdir(), for the reason test/terminal/pty.test.ts gives.
const root = realpathSync(mkdtempSync("/tmp/desk-terminals-"));
const savedHome = process.env.HOME;
beforeAll(() => (process.env.HOME = root));
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

type Desk = ReturnType<typeof startDesk>;
let desk: Desk | undefined;
afterEach(() => {
  // Ends every terminal, and with it every fake shell.
  desk?.guard.revoke("all");
  desk?.server.stop(true);
  desk = undefined;
});

function writeSwitch(file: string, terminal: unknown) {
  writeFileSync(file, JSON.stringify({ rules: [], terminal }));
}

function startDesk(options: Partial<TerminalRouteDeps> & { terminal?: unknown } = {}) {
  const home = realpathSync(mkdtempSync(join(root, "home-")));
  const permissionsFile = join(home, "permissions.json");
  writeSwitch(permissionsFile, options.terminal ?? { on: true });
  const db = new Database(":memory:", { strict: true });
  migrate(db, [...coreMigrations, ...guardMigrations]);
  // The guard needs the port before serving, so borrow a free one from a throwaway server.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  const guard: Guard = createGuard({ port, db });
  const terminals = createTerminalRoutes({ argv: () => FAKE, log: () => {}, isDev: false, ...options, guard, defaults: { workspace: home }, permissionsFile });
  const server = Bun.serve({ hostname: "127.0.0.1", port, routes: terminals.routes, websocket: terminals.websocket, fetch: () => new Response("Not found", { status: 404 }) });
  const host = `127.0.0.1:${port}`;
  const signIn = () => {
    const tokens = guard.redeem(guard.newSetupCode())!;
    return { host, origin: `http://${host}`, cookie: `desk_session_${port}=${tokens.cookie}`, "x-desk-session": tokens.page };
  };
  const headers = signIn();
  function api(method: string, path: string, body?: unknown, sent: Record<string, string> = headers) {
    const json: Record<string, string> = method === "GET" ? {} : { "content-type": "application/json" };
    return fetch(`http://${host}${path}`, { method, headers: { ...sent, ...json }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  return { home, permissionsFile, guard, server, host, headers, signIn, api };
}

const UPGRADE = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };

async function newTerminal(d: Desk, body: object = {}): Promise<{ id: string; folder: string; shell: string }> {
  const res = await d.api("POST", "/api/terminals", { cols: 80, rows: 24, ...body });
  expect(res.status).toBe(200);
  return res.json();
}

// The page's side of a socket: every text frame parsed, every binary frame as text.
async function openSocket(d: Desk, id: string, headers: Record<string, string> = d.headers) {
  // Bun's WebSocket accepts headers; its types only describe the browser constructor.
  const ws = new WebSocket(`ws://${d.host}/api/terminals/${id}/socket`, { headers } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const page = { ws, texts: [] as any[], output: "", closed: undefined as number | undefined };
  ws.onmessage = (e) => {
    if (typeof e.data === "string") page.texts.push(JSON.parse(e.data));
    else page.output += new TextDecoder().decode(e.data as ArrayBuffer);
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
    await Bun.sleep(10);
  }
}

test("every route and the upgrade need a session, desk's own Origin and desk's own Host", async () => {
  desk = startDesk();
  const { id } = await newTerminal(desk);
  const { cookie, "x-desk-session": _token, ...signedOut } = desk.headers;
  // The guard lets a GET from another origin through, as browsers won't let that page read the answer.
  const strangers = [
    { headers: signedOut, status: 401, getStatus: 401 },
    { headers: { ...desk.headers, origin: "http://evil.example" }, status: 403, getStatus: 200 },
    { headers: { ...desk.headers, host: "evil.example" }, status: 421, getStatus: 421 },
  ];
  for (const { headers, status, getStatus } of strangers) {
    expect((await desk.api("GET", "/api/terminals", undefined, headers)).status).toBe(getStatus);
    expect((await desk.api("POST", "/api/terminals", { cols: 80, rows: 24 }, headers)).status).toBe(status);
    expect((await desk.api("DELETE", `/api/terminals/${id}`, undefined, headers)).status).toBe(status);
    const upgrade = await fetch(`http://${desk.host}/api/terminals/${id}/socket`, { headers: { ...headers, ...UPGRADE } });
    expect(upgrade.status).toBe(status);
  }
  expect((await desk.api("GET", "/api/terminals")).status).toBe(200);
});

test("with the switch off, or in dev mode without inDevMode, every route and the upgrade say why", async () => {
  desk = startDesk({ terminal: { on: false } });
  const off = "The terminal is off. Turn it on in Settings, Terminal.";
  const fakeId = "0".repeat(32);
  for (const [method, path] of [["GET", "/api/terminals"], ["POST", "/api/terminals"], ["DELETE", `/api/terminals/${fakeId}`]]) {
    const res = await desk.api(method!, path!, method === "GET" ? undefined : { cols: 80, rows: 24 });
    expect([res.status, await res.text()]).toEqual([403, off]);
  }
  const upgrade = await fetch(`http://${desk.host}/api/terminals/${fakeId}/socket`, { headers: { ...desk.headers, ...UPGRADE } });
  expect([upgrade.status, await upgrade.text()]).toEqual([403, off]);
  expect(upgrade.headers.get("x-content-type-options")).toBe("nosniff");

  desk.server.stop(true);
  desk = startDesk({ isDev: true });
  const res = await desk.api("GET", "/api/terminals");
  expect([res.status, await res.text()]).toEqual([403, "Terminals are off in dev mode unless terminal.inDevMode is on."]);
});

test("a terminal opens in the asked folder or the workspace, is listed, and DELETE ends it", async () => {
  desk = startDesk();
  const folder = join(desk.home, "proj");
  mkdirSync(folder);
  const created = await newTerminal(desk, { folder: `${folder}/` });
  expect(created).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), folder, shell: process.execPath });
  expect((await newTerminal(desk)).folder).toBe(desk.home);

  const listed = await (await desk.api("GET", "/api/terminals")).json();
  expect(listed.map((terminal: { folder: string; state: string }) => [terminal.folder, terminal.state])).toEqual([[folder, "running"], [desk.home, "running"]]);
  expect((await desk.api("DELETE", `/api/terminals/${created.id}`)).status).toBe(200);
  expect((await desk.api("DELETE", `/api/terminals/${created.id}`)).status).toBe(404);
  expect((await (await desk.api("GET", "/api/terminals")).json()).length).toBe(1);
});

test("a bad folder, size or shell is refused with a reason, and the cap with the spec's words", async () => {
  desk = startDesk({ terminal: { on: true, maxRunning: 1 } });
  expect((await desk.api("POST", "/api/terminals", { folder: "relative", cols: 80, rows: 24 })).status).toBe(400);
  expect((await desk.api("POST", "/api/terminals", { folder: join(desk.home, "nope"), cols: 80, rows: 24 })).status).toBe(400);
  expect((await desk.api("POST", "/api/terminals", { folder: desk.permissionsFile, cols: 80, rows: 24 })).status).toBe(400);
  expect((await desk.api("POST", "/api/terminals", { cols: 1, rows: 24 })).status).toBe(400);
  expect((await desk.api("POST", "/api/terminals", { cols: 80, rows: 501 })).status).toBe(400);
  await newTerminal(desk);
  const capped = await desk.api("POST", "/api/terminals", { cols: 80, rows: 24 });
  expect([capped.status, await capped.text()]).toEqual([429, "1 terminals are running, the most at once. Close one, or raise terminal.maxRunning in Settings, Guard rails."]);

  desk.guard.revoke("all");
  desk.server.stop(true);
  desk = startDesk({ argv: () => {
    throw new Error("/bin/nope can't be the terminal's shell");
  } });
  const broken = await desk.api("POST", "/api/terminals", { cols: 80, rows: 24 });
  expect([broken.status, await broken.text()]).toEqual([409, "/bin/nope can't be the terminal's shell"]);
});

test("the socket: ready and the screen, keys in, resize, ack; an unknown terminal is 404", async () => {
  desk = startDesk();
  const { id } = await newTerminal(desk);
  const page = await openSocket(desk, id);
  await waitFor(() => page.output.includes("READY"), "the fake to start");
  expect(page.texts[0]).toMatchObject({ type: "ready", cols: 80, rows: 24, title: "", state: "running" });
  expect(page.texts[0].resync).toBeNumber();

  page.ws.send(new TextEncoder().encode("where\r"));
  await waitFor(() => page.output.includes("WHERE"), "where");
  expect(page.output).toContain(`"cwd":"${desk.home}"`);
  page.ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
  await waitFor(() => page.output.includes("SIZE 100x30"), "the new size");
  page.ws.send(JSON.stringify({ type: "ack", bytes: 1024 }));
  page.ws.send(new TextEncoder().encode("exit 3\r"));
  await waitFor(() => page.texts.some((frame) => frame.type === "exited"), "the exit");
  expect(page.texts.at(-1)).toEqual({ type: "exited", code: 3, signal: null });

  const unknown = await fetch(`http://${desk.host}/api/terminals/${"0".repeat(32)}/socket`, { headers: { ...desk.headers, ...UPGRADE } });
  expect(unknown.status).toBe(404);
});

test("a frame that doesn't parse closes the socket with 1008; an oversized one with 1009", async () => {
  desk = startDesk();
  const { id } = await newTerminal(desk);
  const frames = [
    { frame: "not json", code: 1008 },
    { frame: JSON.stringify({ type: "resize", cols: 1001, rows: 24 }), code: 1008 },
    { frame: JSON.stringify({ type: "paste", text: "rm -rf ~" }), code: 1008 },
    { frame: JSON.stringify({ type: "ack", bytes: 1, pad: "x".repeat(2000) }), code: 1009 },
    { frame: new Uint8Array((64 << 10) + 1), code: 1009 },
  ];
  for (const { frame, code } of frames) {
    const page = await openSocket(desk, id);
    page.ws.send(frame);
    await waitFor(() => page.closed !== undefined, `the close after ${String(frame).slice(0, 30)}`);
    expect(page.closed).toBe(code);
  }
  // A full 64 KB frame is fine. It waits for the fake's raw mode: until then
  // the PTY's line discipline would keep only a line's worth (1024 bytes on macOS).
  const page = await openSocket(desk, id);
  await waitFor(() => page.output.includes("READY"), "the fake to start");
  page.ws.send(new Uint8Array(64 << 10).fill(0x7a));
  await waitFor(() => page.output.includes("total 65536"), "the 64 KB");
});

test("a second page takes the terminal and the first is told", async () => {
  desk = startDesk();
  const { id } = await newTerminal(desk);
  const first = await openSocket(desk, id);
  const second = await openSocket(desk, id);
  await waitFor(() => first.closed !== undefined, "the first page's close");
  expect(first.texts.at(-1)).toEqual({ type: "taken" });
  await waitFor(() => second.output.includes("READY"), "the fake on the second page");
});

test("one sign-out closes only its own sockets; signing out everywhere ends every terminal", async () => {
  desk = startDesk();
  const { id } = await newTerminal(desk);
  const other = desk.signIn();
  const page = await openSocket(desk, id, other);
  desk.guard.revoke(sessionId(desk, other));
  await waitFor(() => page.closed !== undefined, "the signed-out page's close");
  expect(page.closed).toBe(4401);
  expect((await (await desk.api("GET", "/api/terminals")).json()).length).toBe(1);

  const mine = await openSocket(desk, id);
  desk.guard.revoke("all");
  await waitFor(() => mine.closed !== undefined, "the page's close");
  expect(mine.closed).toBe(4401);
  const again = desk.signIn();
  expect(await (await desk.api("GET", "/api/terminals", undefined, again)).json()).toEqual([]);
});

// A session's id for revoke: the first 16 hex of its token's hash, as Settings lists it.
function sessionId(d: Desk, headers: Record<string, string>): string {
  const req = new Request(`http://${d.host}/`, { headers });
  return d.guard.listSessions(req).find((session) => session.current)!.id;
}

// A stand-in PTY, so this test controls time: the switch is read only when the test runs its timer.
test("switching off, or a file that doesn't parse, ends every terminal at the next check", async () => {
  const ptys: { closed: boolean }[] = [];
  const start = (_argv: string[], _cwd: string, _cols: number, _rows: number, _events: PtyEvents) => {
    const pty = { closed: false };
    ptys.push(pty);
    return { pid: 1, write: () => {}, resize: () => {}, close: () => (pty.closed = true) };
  };
  const timers: { ms: number; run: () => void }[] = [];
  const runSwitchCheck = () => {
    const due = timers.filter((timer) => timer.ms === 1000);
    timers.splice(0, timers.length, ...timers.filter((timer) => timer.ms !== 1000));
    for (const timer of due) timer.run();
  };
  desk = startDesk({ start, after: (ms, run) => void timers.push({ ms, run }) });
  await newTerminal(desk);
  await newTerminal(desk);
  expect(timers.filter((timer) => timer.ms === 1000).length).toBe(1);

  writeSwitch(desk.permissionsFile, { on: false });
  runSwitchCheck();
  expect(ptys.map((pty) => pty.closed)).toEqual([true, true]);
  // Nothing is left to watch, so the check stops.
  expect(timers.filter((timer) => timer.ms === 1000)).toEqual([]);

  // Every route refuses while the file can't be read, so a terminal left
  // running then could be neither listed nor closed.
  writeSwitch(desk.permissionsFile, { on: true });
  await newTerminal(desk);
  writeFileSync(desk.permissionsFile, "{ not json");
  runSwitchCheck();
  expect(ptys.map((pty) => pty.closed)).toEqual([true, true, true]);
});

// The golden paths give DESK_TERMINAL_FAKE relative to the repo, and a terminal
// runs in its own folder. config.dev is read when desk loads, hence the process.
test("a relative DESK_TERMINAL_FAKE starts in a folder other than the repo, under DESK_DEV only", async () => {
  const repo = join(import.meta.dir, "../..");
  const folder = realpathSync(mkdtempSync(join(root, "elsewhere-")));
  const script = `
    import { fakeShell } from "${repo}/src/http/terminals.ts";
    import { createTerminals } from "${repo}/src/terminal/sessions.ts";
    import { TERMINAL_DEFAULTS } from "${repo}/src/permissions/terminal.ts";
    const terminals = createTerminals({ setting: () => ({ ...TERMINAL_DEFAULTS, on: true }), argv: fakeShell(), log: () => {} });
    const { id } = terminals.create(${JSON.stringify(folder)}, 80, 24);
    let seen = "";
    const socket = { send: (frame) => (seen += typeof frame === "string" ? frame : new TextDecoder().decode(frame), 1), close: () => {}, getBufferedAmount: () => 0 };
    terminals.attach(id, socket);
    const deadline = Date.now() + 20000;
    while (!seen.includes("READY") && !seen.includes("exited") && Date.now() < deadline) await Bun.sleep(10);
    terminals.endAll();
    console.log(seen.includes("READY") ? "STARTED" : seen);
  `;
  const env = { ...process.env, HOME: root, DESK_HOME: join(root, "desk-home"), DESK_DEV: "1", DESK_TERMINAL_FAKE: "test/terminal/fake-shell.ts" };
  const run = Bun.spawnSync([process.execPath, "-e", script], { cwd: repo, env });
  expect(run.stdout.toString().trim()).toBe("STARTED");
  // Without DESK_DEV, desk's own fake is never used, so its shell is the owner's.
  expect(fakeShell()).toBeUndefined();
});
