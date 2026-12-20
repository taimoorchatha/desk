// The page's end of a terminal's socket (docs/spec/terminal.md, TMI): the URL
// and token, acks, resize after ready, the frames desk sends, what each close
// means, splitting a paste, detaching, and the restart map.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { attachTerminal, rememberRestart, restartedAs, type Notice, type TerminalStatus } from "../../src/web/packages/terminal/socket.ts";

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  sent: (string | Uint8Array)[] = [];
  closedWith: [number, string] | null = null;
  onmessage?: (message: { data: unknown }) => void;
  onclose?: (event: { code: number; reason: string }) => void;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(frame: string | Uint8Array) {
    this.sent.push(frame);
  }
  close(code: number, reason: string) {
    this.closedWith = [code, reason];
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
  }
  text(frame: unknown) {
    this.onmessage!({ data: JSON.stringify(frame) });
  }
  bytes(count: number) {
    this.onmessage!({ data: new Uint8Array(count).buffer });
  }
  closeFromDesk(code: number, reason = "") {
    this.readyState = 3;
    this.onclose!({ code, reason });
  }
  textFrames() {
    return this.sent.filter((frame): frame is string => typeof frame === "string").map((frame) => JSON.parse(frame));
  }
}

const TOKEN = "a".repeat(64);
const stored = new Map<string, string>();
const realWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;
let fetched: string[] = [];

beforeEach(() => {
  FakeSocket.all = [];
  stored.clear();
  stored.set("desk.session", TOKEN);
  fetched = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  (globalThis as any).location = { protocol: "http:", host: "127.0.0.1:4141" };
  (globalThis as any).localStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) };
});
afterEach(() => {
  globalThis.WebSocket = realWebSocket;
  globalThis.fetch = realFetch;
  delete (globalThis as any).location;
  delete (globalThis as any).localStorage;
});

function answerList(res: () => Response) {
  globalThis.fetch = (async (path: string) => {
    fetched.push(path);
    return res();
  }) as unknown as typeof fetch;
}

// A screen that finishes each write when the test says so, as xterm.js does once it has parsed.
function fakeScreen(cols = 80, rows = 24) {
  const pending: (() => void)[] = [];
  const written: number[] = [];
  const screen = {
    cols,
    rows,
    write(bytes: Uint8Array, done: () => void) {
      written.push(bytes.length);
      pending.push(done);
    },
  };
  const finish = () => pending.splice(0).forEach((done) => done());
  return { screen, written, finish };
}

function attach(id = "t1", screen = fakeScreen().screen) {
  const statuses: TerminalStatus[] = [];
  const notices: Notice[] = [];
  const waits: [number, () => void][] = [];
  const attached = attachTerminal(id, screen, { status: (s) => statuses.push(s), notice: (n) => notices.push(n) }, (ms, run) => void waits.push([ms, run]));
  return { attached, statuses, notices, waits, socket: FakeSocket.all.at(-1)! };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the socket goes to the terminal's route with the page's token, for binary frames", () => {
  const { socket, statuses } = attach("abc");
  expect(socket.url).toBe(`ws://127.0.0.1:4141/api/terminals/abc/socket?s=${TOKEN}`);
  expect(socket.binaryType).toBe("arraybuffer");
  expect(statuses).toEqual([{ kind: "connecting" }]);
});

test("output is acknowledged once 64 KB of it is written into the screen, not when it arrives", () => {
  const { screen, written, finish } = fakeScreen();
  const { socket } = attach("t1", screen);
  socket.open();
  socket.bytes(40 << 10);
  socket.bytes(40 << 10);
  expect(written).toEqual([40 << 10, 40 << 10]);
  expect(socket.textFrames()).toEqual([]);
  finish();
  expect(socket.textFrames()).toEqual([{ type: "ack", bytes: 80 << 10 }]);
  socket.bytes(10);
  finish();
  expect(socket.textFrames()).toHaveLength(1);
});

test("ready tells desk the page's grid only when it differs, and a running terminal shows", () => {
  const first = attach("t1", fakeScreen(100, 30).screen);
  first.socket.open();
  first.socket.text({ type: "ready", cols: 80, rows: 24, title: "", state: "running" });
  expect(first.socket.textFrames()).toEqual([{ type: "resize", cols: 100, rows: 30 }]);
  expect(first.statuses.at(-1)).toEqual({ kind: "running" });

  const second = attach("t2", fakeScreen(80, 24).screen);
  second.socket.open();
  second.socket.text({ type: "ready", cols: 80, rows: 24, title: "", state: "exited" });
  expect(second.socket.textFrames()).toEqual([]);
  expect(second.statuses).toEqual([{ kind: "connecting" }]);
  second.socket.text({ type: "exited", code: 3, signal: null });
  expect(second.statuses.at(-1)).toEqual({ kind: "exited", code: 3, signal: null });
});

test("skipped and dropped are notices", () => {
  const { socket, notices } = attach();
  socket.text({ type: "skipped", bytes: 5000 });
  socket.text({ type: "dropped", bytes: 12 });
  expect(notices).toEqual([
    { kind: "skipped", bytes: 5000 },
    { kind: "dropped", bytes: 12 },
  ]);
});

// A screen that answers a cursor-position query as it parses it, as xterm.js
// does through onData, before that write's callback.
function answeringScreen(answer: (reply: string) => void) {
  const { screen, finish } = fakeScreen();
  const write = screen.write;
  screen.write = (bytes, done) => {
    if (new TextDecoder().decode(bytes).includes("\x1b[6n")) answer("\x1b[1;1R");
    write(bytes, done);
  };
  return { screen, finish };
}
const query = (text: string) => ({ data: new TextEncoder().encode(text).buffer });
const typed = (socket: FakeSocket) => socket.sent.filter((frame) => typeof frame !== "string").map((frame) => new TextDecoder().decode(frame as Uint8Array));

test("xterm.js's answers to queries in desk's replay never reach the program; later ones do", () => {
  let attached: ReturnType<typeof attachTerminal> | undefined;
  const { screen, finish } = answeringScreen((reply) => attached?.input(reply));
  const shown = attach("t1", screen);
  attached = shown.attached;
  const { socket } = shown;
  socket.open();
  const replay = "\x1bcold prompt \x1b[6n";
  socket.text({ type: "ready", cols: 80, rows: 24, title: "", state: "running", resync: replay.length });
  socket.onmessage!(query(replay.slice(0, 10)));
  socket.onmessage!(query(replay.slice(10)));
  attached.input("typed mid-replay");
  finish();
  expect(typed(socket)).toEqual([]);

  socket.onmessage!(query("\x1b[6n"));
  finish();
  expect(typed(socket)).toEqual(["\x1b[1;1R"]);

});

test("the attachment says it is replaying from desk's ready until the replay is written", () => {
  const { screen, finish } = fakeScreen();
  const { attached, socket } = attach("t1", screen);
  socket.open();
  expect(attached.isReplaying()).toBe(false);
  socket.text({ type: "ready", cols: 80, rows: 24, title: "", state: "running", resync: 8 });
  socket.onmessage!(query("12345678"));
  expect(attached.isReplaying()).toBe(true);
  finish();
  expect(attached.isReplaying()).toBe(false);
});

// In a flood skipped comes again and again; holding keys through each resync
// kept Ctrl+C from ever reaching the program (decision 10, G477).
test("keys typed while a page that fell behind is resynced reach the program at once", () => {
  const { screen } = fakeScreen();
  const { attached, socket } = attach("t1", screen);
  socket.open();
  socket.text({ type: "ready", cols: 80, rows: 24, title: "", state: "running", resync: 0 });
  socket.text({ type: "skipped", bytes: 5000, resync: 4 });
  socket.onmessage!(query("1234"));
  expect(attached.isReplaying()).toBe(false);
  attached.input("\x03");
  expect(typed(socket)).toEqual(["\x03"]);
});

test("taken by another tab stays taken when desk then closes the socket", () => {
  answerList(() => Response.json([]));
  const { socket, statuses } = attach();
  socket.text({ type: "taken" });
  socket.closeFromDesk(1000, "Opened in another tab");
  expect(statuses.at(-1)).toEqual({ kind: "taken" });
  expect(fetched).toEqual([]);
});

test("each of desk's close codes says what happened", () => {
  const ended = attach("a");
  ended.socket.closeFromDesk(4404);
  expect(ended.statuses.at(-1)).toEqual({ kind: "ended", text: "Ended when desk stopped" });
  const closed = attach("b");
  closed.socket.closeFromDesk(1000, "Terminal closed");
  expect(closed.statuses.at(-1)).toEqual({ kind: "ended", text: "Ended" });
  const signedOut = attach("c");
  signedOut.socket.closeFromDesk(4401);
  expect(signedOut.statuses.at(-1)).toEqual({ kind: "signed-out" });
});

test("a page that fell behind opens the socket again at once, to resync", () => {
  const { socket } = attach("t1");
  socket.closeFromDesk(1013, "Fell behind");
  expect(FakeSocket.all).toHaveLength(2);
  expect(FakeSocket.all[1]!.url).toContain("/api/terminals/t1/socket");
});

test("a close before open asks desk's list: listed retries after a wait, gone ends, off shows desk's words", async () => {
  answerList(() => Response.json([{ id: "t1" }]));
  const listed = attach("t1");
  listed.socket.closeFromDesk(1006);
  await settle();
  expect(fetched).toEqual(["/api/terminals"]);
  expect(listed.waits.map(([ms]) => ms)).toEqual([500]);
  listed.waits[0]![1]();
  expect(FakeSocket.all).toHaveLength(2);

  answerList(() => Response.json([{ id: "other" }]));
  const gone = attach("t2");
  gone.socket.closeFromDesk(1006);
  await settle();
  expect(gone.statuses.at(-1)).toEqual({ kind: "ended", text: "Ended when desk stopped" });

  const off = "The terminal is off. Turn it on in Settings, Terminal.";
  answerList(() => new Response(off, { status: 403 }));
  const refused = attach("t3");
  refused.socket.closeFromDesk(1006);
  await settle();
  expect(refused.statuses.at(-1)).toEqual({ kind: "refused", text: off });
});

test("a paste is split into frames of at most 64 KB, and nothing is sent before the socket opens", () => {
  const { socket, attached } = attach();
  attached.input("early");
  expect(socket.sent).toEqual([]);
  socket.open();
  attached.input("x".repeat(150 << 10));
  const sizes = socket.sent.map((frame) => (frame as Uint8Array).length);
  expect(sizes).toEqual([64 << 10, 64 << 10, 22 << 10]);
  attached.resize(120, 40);
  expect(socket.textFrames()).toEqual([{ type: "resize", cols: 120, rows: 40 }]);
});

test("detaching closes the socket and nothing reopens it", async () => {
  answerList(() => Response.json([{ id: "t1" }]));
  const { socket, attached, statuses, waits } = attach();
  attached.detach();
  expect(socket.closedWith).toEqual([1000, "Hidden"]);
  socket.onclose!({ code: 1006, reason: "" });
  await settle();
  expect(FakeSocket.all).toHaveLength(1);
  expect(fetched).toEqual([]);
  expect(waits).toEqual([]);
  expect(statuses).toEqual([{ kind: "connecting" }]);
});

test("a restarted tab finds its newest terminal, and only the last 20 are kept", () => {
  expect(restartedAs("tab")).toBe("tab");
  rememberRestart("tab", "new1");
  rememberRestart("tab", "new2");
  expect(restartedAs("tab")).toBe("new2");
  for (let i = 0; i < 25; i++) rememberRestart(`other${i}`, `id${i}`);
  expect(restartedAs("tab")).toBe("tab");
  expect(restartedAs("other24")).toBe("id24");
  expect(Object.keys(JSON.parse(stored.get("desk.terminal.restarts")!))).toHaveLength(20);
});
