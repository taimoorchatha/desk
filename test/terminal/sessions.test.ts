// Terminal sessions on the fake shell only, never the owner's own (docs/spec/terminal.md, "Tests").
// Flow control is checked on a stand-in PTY, so each test controls exactly what output arrives when.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { TERMINAL_DEFAULTS, type TerminalSetting } from "../../src/permissions/terminal.ts";
import type { PtyEvents } from "../../src/terminal/pty.ts";
import { createTerminals, type TerminalSocket } from "../../src/terminal/sessions.ts";

// Each real test starts a Bun process, which takes seconds on a loaded machine.
setDefaultTimeout(30_000);
const FAKE = [process.execPath, join(import.meta.dir, "fake-shell.ts")];
// Not under tmpdir(), for the reason test/terminal/pty.test.ts gives.
const fakeHome = realpathSync(mkdtempSync("/tmp/desk-sessions-"));
const savedHome = process.env.HOME;
beforeAll(() => (process.env.HOME = fakeHome));
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});

async function waitFor(isDone: () => boolean, what: string) {
  const deadline = Date.now() + 25_000;
  while (!isDone()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

function settingOf(change: Partial<TerminalSetting> = {}) {
  return () => ({ ...TERMINAL_DEFAULTS, on: true, ...change });
}

function fakeSocket() {
  const socket = {
    texts: [] as any[],
    binary: [] as Uint8Array[],
    // Each frame in the order sent: a text frame's type, or "output".
    order: [] as string[],
    closed: undefined as number | undefined,
    queued: 0,
    sendResult: 1,
    send(frame: string | Uint8Array) {
      if (typeof frame === "string") socket.texts.push(JSON.parse(frame));
      else socket.binary.push(frame.slice());
      socket.order.push(typeof frame === "string" ? JSON.parse(frame).type : "output");
      return socket.sendResult;
    },
    close(code?: number) {
      socket.closed = code;
    },
    getBufferedAmount: () => socket.queued,
    output: () => new TextDecoder().decode(Buffer.concat(socket.binary)),
    bytesSent: () => socket.binary.reduce((sum, frame) => sum + frame.length, 0),
  };
  return socket satisfies TerminalSocket;
}

// A stand-in PTY: the test calls its events and reads what was written to it.
function standIn() {
  const ptys: { events: PtyEvents; written: number; closed: boolean; sizes: string[] }[] = [];
  const start = (_argv: string[], _cwd: string, _cols: number, _rows: number, events: PtyEvents) => {
    const pty = { events, written: 0, closed: false, sizes: [] as string[] };
    ptys.push(pty);
    const resize = (cols: number, rows: number) => pty.sizes.push(`${cols}x${rows}`);
    return { pid: 1, write: (bytes: Uint8Array | string) => (pty.written += bytes.length), resize, close: () => (pty.closed = true) };
  };
  return { ptys, start };
}

// Timers that run only when the test says, each with the wait it asked for.
function manualTimers() {
  const waiting: { ms: number; run: () => void }[] = [];
  const after = (ms: number, run: () => void) => void waiting.push({ ms, run });
  const runAll = () => {
    for (const timer of waiting.splice(0)) timer.run();
  };
  return { waiting, after, runAll };
}

test("the cap counts running terminals; one that exits frees its place and stays listed with its code", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf({ maxRunning: 1 }), argv: () => FAKE, start });
  const first = terminals.create(fakeHome, 80, 24);
  if ("refused" in first) throw new Error(first.refused);
  expect(first).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), folder: fakeHome, shell: process.execPath });
  expect(terminals.create(fakeHome, 80, 24)).toEqual({
    refused: "1 terminals are running, the most at once. Close one, or raise terminal.maxRunning in Settings, Guard rails.",
  });

  ptys[0]!.events.exit(3, null);
  expect(terminals.list()).toEqual([{ id: first.id, folder: fakeHome, title: "", state: "exited", exitCode: 3, startedAt: expect.any(Number) }]);
  expect("id" in terminals.create(fakeHome, 80, 24)).toBe(true);
  expect(terminals.list().map((terminal) => terminal.state)).toEqual(["exited", "running"]);
});

test("closing hangs up the PTY and forgets the terminal; endAll ends every one", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start });
  const ids = [0, 1, 2].map(() => (terminals.create(fakeHome, 80, 24) as { id: string }).id);

  expect(terminals.close(ids[0]!)).toBe(true);
  expect(ptys[0]!.closed).toBe(true);
  expect(terminals.close(ids[0]!)).toBe(false);
  expect(terminals.list().map((terminal) => terminal.id)).toEqual(ids.slice(1));

  terminals.endAll();
  expect(ptys.map((pty) => pty.closed)).toEqual([true, true, true]);
  expect(terminals.list()).toEqual([]);
});

// Bun doesn't close the master when the shell exits, so only close() frees it from the system's pool.
test("closing a terminal whose shell already exited still closes its PTY", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  ptys[0]!.events.exit(0, null);
  terminals.close(id);
  expect(ptys[0]!.closed).toBe(true);
});

test("a second page takes the terminal: the first is told and closed, the second gets ready and the ring", async () => {
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const first = fakeSocket();
  terminals.attach(id, first);
  await waitFor(() => first.output().includes("READY"), "the fake to start");

  const second = fakeSocket();
  terminals.attach(id, second);
  expect(first.texts.at(-1)).toEqual({ type: "taken" });
  expect(first.closed).toBe(1000);
  expect(second.texts[0]).toEqual({ type: "ready", cols: 80, rows: 24, title: "", state: "running", resync: second.bytesSent() });
  expect(second.output()).toStartWith("\x1bc");
  expect(second.output()).toContain("READY");
  terminals.endAll();
  expect(second.closed).toBe(1000);
});

test("the attached page is told when the shell exits, and a page attaching later too", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const socket = fakeSocket();
  terminals.attach(id, socket);
  ptys[0]!.events.exit(null, "SIGHUP");
  expect(socket.texts.at(-1)).toEqual({ type: "exited", code: null, signal: "SIGHUP" });
  const later = fakeSocket();
  terminals.attach(id, later);
  expect(later.texts).toEqual([{ type: "ready", cols: 80, rows: 24, title: "", state: "exited", resync: later.bytesSent() }, { type: "exited", code: null, signal: "SIGHUP" }]);
});

const KB = 1024;
const zs = (bytes: number) => new Uint8Array(bytes).fill(0x7a);

test("output stops at 256 KB unacknowledged and goes on as the page acknowledges, in frames of at most 64 KB", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf({ scrollbackKB: 2048 }), argv: () => FAKE, start });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const socket = fakeSocket();
  terminals.attach(id, socket);

  ptys[0]!.events.data(zs(1024 * KB));
  expect(socket.bytesSent()).toBe(256 * KB);
  expect(Math.max(...socket.binary.map((frame) => frame.length))).toBe(64 * KB);

  terminals.ack(id, socket, 100 * KB);
  expect(socket.bytesSent()).toBe(356 * KB);
  // An ack from a socket that isn't attached counts for nothing.
  terminals.ack(id, fakeSocket(), 100 * KB);
  expect(socket.bytesSent()).toBe(356 * KB);
  // An ack past what was sent opens the whole window and no more.
  terminals.ack(id, socket, 10_000 * KB);
  expect(socket.bytesSent()).toBe(612 * KB);
});

test("`exited` waits until the page has all the output the shell wrote, even past a full window", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf({ scrollbackKB: 2048 }), argv: () => FAKE, start });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const socket = fakeSocket();
  terminals.attach(id, socket);
  const resyncBytes = socket.bytesSent();
  ptys[0]!.events.data(zs(600 * KB));
  ptys[0]!.events.exit(3, null);
  expect(socket.order).not.toContain("exited");

  for (const _ of [1, 2, 3]) terminals.ack(id, socket, 10_000 * KB);
  expect(socket.bytesSent()).toBe(resyncBytes + 600 * KB);
  expect(socket.order.filter((type) => type === "exited")).toEqual(["exited"]);
  expect(socket.order.at(-1)).toBe("exited");
});

test("a socket whose queue is full gets nothing more until Bun's drain", () => {
  const { ptys, start } = standIn();
  const timers = manualTimers();
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start, after: timers.after });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const socket = fakeSocket();
  terminals.attach(id, socket);
  const before = socket.bytesSent();
  socket.queued = 1024 * KB;
  ptys[0]!.events.data(zs(10 * KB));
  // The coalescing timer has fired, so only the full queue holds the output.
  timers.runAll();
  expect(socket.bytesSent()).toBe(before);
  socket.queued = 0;
  terminals.drained(id, socket);
  expect(socket.bytesSent()).toBe(before + 10 * KB);
});

// The page drops its keys, and the replay's bells, clipboard questions and
// query answers, until it has written this many bytes (T-11, audit 2 UI-3).
test("ready says how many bytes of replay follow it, and live output comes after them", () => {
  const { ptys, start } = standIn();
  const timers = manualTimers();
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start, after: timers.after });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  ptys[0]!.events.data(new TextEncoder().encode("old\x07\x1b]52;c;aGk=\x07"));
  const socket = fakeSocket();
  terminals.attach(id, socket);
  const replay = socket.bytesSent();
  expect(replay).toBeGreaterThan(0);
  expect(socket.texts[0]).toMatchObject({ type: "ready", resync: replay });
  expect(socket.output()).toContain("\x1b]52;c;aGk=");

  ptys[0]!.events.data(new TextEncoder().encode("new"));
  timers.runAll();
  expect(socket.bytesSent()).toBe(replay + 3);
});

test("a page that fell further behind than the ring is told what it skipped and resynced", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf({ scrollbackKB: 64 }), argv: () => FAKE, start });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const socket = fakeSocket();
  terminals.attach(id, socket);
  const resyncBytes = socket.bytesSent();
  // The window fills a ring's worth at a time, then the ring moves on without the page.
  for (const _ of [1, 2, 3, 4, 5, 6]) ptys[0]!.events.data(zs(64 * KB));
  ptys[0]!.events.data(new TextEncoder().encode("\r\nthe end"));
  expect(socket.bytesSent()).toBe(256 * KB);
  expect(socket.texts.some((frame) => frame.type === "skipped")).toBe(false);

  terminals.ack(id, socket, 10_000 * KB);
  const sentTo = 256 * KB - resyncBytes;
  const ringStart = 384 * KB + 9 - 64 * KB;
  const skipped = ringStart - sentTo;
  // No replay length: in a flood skipped comes again and again, and the page
  // holds keys during a replay, so with one Ctrl+C couldn't stop the flood.
  expect(socket.texts.at(-1)).toEqual({ type: "skipped", bytes: skipped });
  expect(socket.output()).toEndWith("\x1bcthe end\x1b[?1000l\x1b[?1l\x1b[?25h\x1b[?1004l\x1b[?1006l\x1b[?2004l");
});

test("a flood with a page slower than the program never holds more than 256 KB unacknowledged, resyncs included", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf({ scrollbackKB: 1024 }), argv: () => FAKE, start });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const socket = fakeSocket();
  terminals.attach(id, socket);
  const lines = new TextEncoder().encode("y\n".repeat(32 * KB));
  let acked = 0;
  for (let tick = 0; tick < 400; tick++) {
    ptys[0]!.events.data(lines);
    expect(socket.bytesSent() - acked).toBeLessThanOrEqual(256 * KB);
    if (tick % 2 === 1) continue;
    const bytes = Math.min(64 * KB, socket.bytesSent() - acked);
    acked += bytes;
    terminals.ack(id, socket, bytes);
    expect(socket.bytesSent() - acked).toBeLessThanOrEqual(256 * KB);
  }
  expect(socket.order).toContain("skipped");
});

test("an attaching page's resync waits for the socket's queue and fills only the window", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf({ scrollbackKB: 1024 }), argv: () => FAKE, start });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  ptys[0]!.events.data(new TextEncoder().encode("y\n".repeat(300 * KB)));
  const socket = fakeSocket();
  socket.queued = 1024 * KB;
  terminals.attach(id, socket);
  expect(socket.order).toEqual(["ready"]);
  socket.queued = 0;
  terminals.drained(id, socket);
  expect(socket.bytesSent()).toBe(256 * KB);
});

test("a frame Bun drops closes the socket, so the page reattaches instead of missing output", () => {
  const { ptys, start } = standIn();
  const timers = manualTimers();
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start, after: timers.after });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const socket = fakeSocket();
  terminals.attach(id, socket);
  socket.sendResult = 0;
  ptys[0]!.events.data(zs(10));
  timers.runAll();
  expect(socket.closed).toBe(1013);
  socket.sendResult = 1;
  ptys[0]!.events.data(zs(10));
  timers.runAll();
  expect(socket.binary.length).toBe(2);
});

test("only the attached page types into the shell and sizes it, and the shell's own exit reaches it", async () => {
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const first = fakeSocket();
  terminals.attach(id, first);
  const second = fakeSocket();
  terminals.attach(id, second);
  await waitFor(() => second.output().includes("READY"), "the fake to start");

  terminals.input(id, first, new TextEncoder().encode("a"));
  terminals.input(id, second, new TextEncoder().encode("b"));
  terminals.resize(id, first, 100, 30);
  terminals.resize(id, second, 120, 40);
  await waitFor(() => second.output().includes("SIZE 120x40"), "the new size");
  // The b is the first byte the shell read: the taken page's a never arrived.
  await waitFor(() => second.output().includes("READ 62 total 1\r"), "the b");
  expect(second.output()).not.toContain("SIZE 100x30");

  terminals.input(id, second, new TextEncoder().encode("\rexit 3\r"));
  await waitFor(() => terminals.list()[0]!.state === "exited", "the exit");
  expect(terminals.list()[0]!.exitCode).toBe(3);
  expect(second.texts.at(-1)).toEqual({ type: "exited", code: 3, signal: null });
});

test("input past 8 MB the program hasn't read is dropped and the page told, until the PTY drains", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const socket = fakeSocket();
  terminals.attach(id, socket);
  for (let frame = 0; frame < 128; frame++) terminals.input(id, socket, zs(64 * KB));
  expect(ptys[0]!.written).toBe(8192 * KB);
  terminals.input(id, socket, zs(1));
  expect(ptys[0]!.written).toBe(8192 * KB);
  expect(socket.texts.at(-1)).toEqual({ type: "dropped", bytes: 1 });
  ptys[0]!.events.drain();
  terminals.input(id, socket, zs(1));
  expect(ptys[0]!.written).toBe(8192 * KB + 1);
});

test("output is gathered for 8 ms into one frame, and a full 64 KB frame goes at once", () => {
  const { ptys, start } = standIn();
  const timers = manualTimers();
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start, after: timers.after });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  const socket = fakeSocket();
  terminals.attach(id, socket);
  const framesAtAttach = socket.binary.length;

  for (const letter of "abc") ptys[0]!.events.data(new TextEncoder().encode(letter));
  expect(socket.binary.length).toBe(framesAtAttach);
  expect(timers.waiting.map((timer) => timer.ms)).toEqual([8]);
  timers.runAll();
  expect(new TextDecoder().decode(socket.binary.at(-1))).toBe("abc");

  ptys[0]!.events.data(zs(40 * KB));
  expect(socket.binary.length).toBe(framesAtAttach + 1);
  ptys[0]!.events.data(zs(40 * KB));
  expect(socket.binary.slice(framesAtAttach + 1).map((frame) => frame.length)).toEqual([64 * KB, 16 * KB]);
});

test("a page attaching while a program holds the alternate screen nudges its size so it redraws; a shell at its prompt isn't", () => {
  const { ptys, start } = standIn();
  const timers = manualTimers();
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start, after: timers.after });
  const { id } = terminals.create(fakeHome, 80, 24) as { id: string };
  terminals.attach(id, fakeSocket());
  expect(ptys[0]!.sizes).toEqual([]);

  ptys[0]!.events.data(new TextEncoder().encode("\x1b[?1049hthe program's screen"));
  timers.runAll();
  terminals.attach(id, fakeSocket());
  expect(ptys[0]!.sizes).toEqual(["80x23"]);
  expect(timers.waiting.map((timer) => timer.ms)).toEqual([50]);
  timers.runAll();
  expect(ptys[0]!.sizes).toEqual(["80x23", "80x24"]);

  // A terminal closed between the two halves isn't resized again.
  terminals.attach(id, fakeSocket());
  terminals.close(id);
  timers.runAll();
  expect(ptys[0]!.sizes).toEqual(["80x23", "80x24", "80x23"]);
});

test("desk's own output gets one line when a terminal starts and one when it ends, never its bytes", () => {
  const { ptys, start } = standIn();
  const lines: string[] = [];
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start, log: (line) => lines.push(line) });
  // The stand-in starts nothing, so the folder needn't exist.
  const { id } = terminals.create(join(homedir(), "proj"), 80, 24) as { id: string };
  ptys[0]!.events.data(new TextEncoder().encode("secret output"));
  ptys[0]!.events.exit(3, null);
  terminals.create("/", 80, 24);
  ptys[1]!.events.exit(null, "SIGHUP");
  const name = `terminal ${id.slice(0, 4)}…`;
  expect(lines.slice(0, 2)).toEqual([`desk: ${name} started in ~/proj`, `desk: ${name} ended with code 3`]);
  expect(lines[2]).toMatch(/^desk: terminal [0-9a-f]{4}… started in \/$/);
  expect(lines[3]).toMatch(/^desk: terminal [0-9a-f]{4}… ended by SIGHUP$/);
});
