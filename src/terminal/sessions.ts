// The running terminals (docs/spec/terminal.md, decision 4): each one's PTY,
// its ring of recent output, and at most one attached page. Only
// src/http/terminals.ts may import this; it checks the guard and the switch
// and parses the page's frames, so everything here trusts its caller.
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type { TerminalSetting } from "../permissions/terminal.ts";
import { loginShell, type Pty, startPty } from "./pty.ts";
import { buildResync, Screen } from "./screen.ts";

// What this needs of Bun's ServerWebSocket. send returns 0 when Bun drops the frame.
export type TerminalSocket = {
  send(frame: string | Uint8Array): number;
  close(code?: number, reason?: string): void;
  getBufferedAmount(): number;
};

export type TerminalInfo = { id: string; folder: string; title: string; state: "running" | "exited"; exitCode?: number; startedAt: number };

const FRAME_BYTES = 64 << 10;
// The most output the page holds unacknowledged, so Ctrl+C is felt at once in a flood.
const WINDOW_BYTES = 256 << 10;
const SOCKET_QUEUE_BYTES = 1 << 20;
const INPUT_CAP_BYTES = 8 << 20;
const FELL_BEHIND = 1013;
// Output waits this long for more before it is sent, so a program writing a
// byte at a time costs one frame per 8 ms, not one per byte.
const COALESCE_MS = 8;
// Between the two halves of the nudge, so the program sees two sizes.
const NUDGE_MS = 50;

// `resync` holds the part of a resync not yet sent; live output resumes at sentTo after it.
type Attached = { socket: TerminalSocket; sentTo: number; unacked: number; resync: Uint8Array; toldExit: boolean };
type Terminal = {
  id: string;
  folder: string;
  startedAt: number;
  pty: Pty;
  screen: Screen;
  cols: number;
  rows: number;
  // Input written since the PTY last drained, which the program hasn't read yet.
  unread: number;
  exit?: { code: number | null; signal: string | null };
  attached?: Attached;
  // A coalescing wait is under way.
  flushPending: boolean;
};

export type TerminalsOptions = {
  setting: () => TerminalSetting;
  // The program to run; tests give the fake shell, never the owner's.
  argv?: (shell?: string) => string[];
  start?: typeof startPty;
  // Tests pass fakes for the coalescing and nudge timers, and for desk's own output.
  after?: (ms: number, run: () => void) => void;
  log?: (line: string) => void;
};

// desk's own output names a terminal by the start of its id, never its bytes.
function shortName(id: string): string {
  return `terminal ${id.slice(0, 4)}…`;
}

function shownFolder(folder: string): string {
  const home = homedir();
  const isInHome = folder === home || folder.startsWith(`${home}/`);
  return isInHome ? `~${folder.slice(home.length)}` : folder;
}

export function createTerminals(options: TerminalsOptions) {
  const argvFor = options.argv ?? loginShell;
  const start = options.start ?? startPty;
  const after = options.after ?? ((ms: number, run: () => void) => void setTimeout(run, ms));
  const log = options.log ?? console.log;
  const terminals = new Map<string, Terminal>();

  // Bun drops a frame only past its own limit; a gap would garble the screen,
  // so the socket closes and the page reattaches and resyncs.
  function send(terminal: Terminal, frame: string | Uint8Array): boolean {
    const attached = terminal.attached;
    if (!attached) return false;
    if (attached.socket.send(frame) !== 0) return true;
    terminal.attached = undefined;
    attached.socket.close(FELL_BEHIND, "Fell behind");
    return false;
  }

  // A resync can be the whole ring (up to 8 MB), so pump paces it like live output.
  function resync(terminal: Terminal, attached: Attached): void {
    attached.resync = buildResync(terminal.screen);
    attached.sentTo = terminal.screen.resumeAt;
  }

  // Sends the pending resync, then from the ring, while the page's window and the
  // socket's queue have room. A page that fell further behind than the ring is told so and resynced.
  // `exited` goes last, once the page has every byte the shell wrote.
  function pump(terminal: Terminal): void {
    const attached = terminal.attached;
    if (!attached) return;
    while (attached.resync.length > 0 || attached.sentTo < terminal.screen.end) {
      const room = Math.min(FRAME_BYTES, WINDOW_BYTES - attached.unacked);
      const isQueueFull = attached.socket.getBufferedAmount() >= SOCKET_QUEUE_BYTES;
      if (room <= 0 || isQueueFull) return;
      if (attached.resync.length > 0) {
        const frame = attached.resync.subarray(0, room);
        if (!send(terminal, frame)) return;
        attached.resync = attached.resync.subarray(frame.length);
        attached.unacked += frame.length;
        continue;
      }
      if (attached.sentTo < terminal.screen.start) {
        // No replay length here, unlike ready: in a flood skipped comes again
        // and again, and the page holds keys during a replay, so Ctrl+C
        // couldn't stop the flood (terminal.md decision 10).
        if (!send(terminal, JSON.stringify({ type: "skipped", bytes: terminal.screen.start - attached.sentTo }))) return;
        resync(terminal, attached);
        continue;
      }
      const bytes = terminal.screen.read(attached.sentTo, room);
      if (!send(terminal, bytes)) return;
      attached.sentTo += bytes.length;
      attached.unacked += bytes.length;
    }
    if (!terminal.exit || attached.toldExit) return;
    attached.toldExit = true;
    send(terminal, JSON.stringify({ type: "exited", ...terminal.exit }));
  }

  function flush(terminal: Terminal): void {
    terminal.flushPending = false;
    pump(terminal);
  }

  // The ring takes every chunk at once; the page gets them gathered, after
  // 8 ms or once a full frame is waiting, whichever is first.
  function output(id: string, bytes: Uint8Array): void {
    const terminal = terminals.get(id);
    if (!terminal) return;
    terminal.screen.write(bytes);
    if (!terminal.attached) return;
    const waiting = terminal.screen.end - terminal.attached.sentTo;
    if (waiting >= FRAME_BYTES) return flush(terminal);
    if (terminal.flushPending) return;
    terminal.flushPending = true;
    after(COALESCE_MS, () => flush(terminal));
  }

  // Logged even for a terminal already closed: its shell ends after the hangup.
  function exited(id: string, code: number | null, signal: string | null): void {
    log(`desk: ${shortName(id)} ended ${signal ? `by ${signal}` : `with code ${code}`}`);
    const terminal = terminals.get(id);
    if (!terminal) return;
    terminal.exit = { code, signal };
    pump(terminal);
  }

  function create(folder: string, cols: number, rows: number): { id: string; folder: string; shell: string } | { refused: string } {
    const setting = options.setting();
    const running = [...terminals.values()].filter((terminal) => !terminal.exit).length;
    if (running >= setting.maxRunning) {
      return { refused: `${setting.maxRunning} terminals are running, the most at once. Close one, or raise terminal.maxRunning in Settings, Guard rails.` };
    }
    const argv = argvFor(setting.shell);
    const id = randomBytes(16).toString("hex");
    const events = { data: (bytes: Uint8Array) => output(id, bytes), drain: () => inputRead(id), exit: (code: number | null, signal: string | null) => exited(id, code, signal) };
    const pty = start(argv, folder, cols, rows, events);
    terminals.set(id, { id, folder, startedAt: Date.now(), pty, screen: new Screen(setting.scrollbackKB * 1024), cols, rows, unread: 0, flushPending: false });
    log(`desk: ${shortName(id)} started in ${shownFolder(folder)}`);
    return { id, folder, shell: argv[0]! };
  }

  function list(): TerminalInfo[] {
    return [...terminals.values()].map((terminal) => {
      const info: TerminalInfo = { id: terminal.id, folder: terminal.folder, title: terminal.screen.title, state: terminal.exit ? "exited" : "running", startedAt: terminal.startedAt };
      const code = terminal.exit?.code;
      if (typeof code === "number") info.exitCode = code;
      return info;
    });
  }

  // Closing the PTY hangs up the shell; pty.ts kills it if it ignores that.
  // An exited shell's PTY is closed too: Bun keeps the master open until a GC.
  function close(id: string): boolean {
    const terminal = terminals.get(id);
    if (!terminal) return false;
    terminals.delete(id);
    terminal.pty.close();
    terminal.attached?.socket.close(1000, "Terminal closed");
    return true;
  }

  // Switched off, or "Sign out everywhere".
  function endAll(): void {
    for (const id of [...terminals.keys()]) close(id);
  }

  // One page at a time: a second attach takes the terminal from the first.
  function attach(id: string, socket: TerminalSocket): boolean {
    const terminal = terminals.get(id);
    if (!terminal) return false;
    const previous = terminal.attached;
    const attached = { socket, sentTo: 0, unacked: 0, resync: new Uint8Array(0), toldExit: false };
    terminal.attached = attached;
    if (previous) {
      previous.socket.send(JSON.stringify({ type: "taken" }));
      previous.socket.close(1000, "Opened in another tab");
    }
    const state = terminal.exit ? "exited" : "running";
    // The replay's length goes with ready, so the page can tell old bytes from
    // new: it drops its own keys, and the bells, clipboard questions and query
    // answers in the replay, until that many are written (T-11, UI-3).
    resync(terminal, attached);
    send(terminal, JSON.stringify({ type: "ready", cols: terminal.cols, rows: terminal.rows, title: terminal.screen.title, state, resync: attached.resync.length }));
    pump(terminal);
    if (terminal.screen.inAlternateScreen && !terminal.exit) nudge(terminal);
    return true;
  }

  // The alternate screen is gone from the resync, so the full-screen program
  // must draw it again: one row smaller and back gives it two SIGWINCH, and
  // curses and Ink programs redraw on each. A shell at its prompt isn't nudged.
  function nudge(terminal: Terminal): void {
    const smaller = terminal.rows > 1 ? terminal.rows - 1 : terminal.rows + 1;
    terminal.pty.resize(terminal.cols, smaller);
    after(NUDGE_MS, () => {
      const isGone = terminals.get(terminal.id) !== terminal || terminal.exit !== undefined;
      if (!isGone) terminal.pty.resize(terminal.cols, terminal.rows);
    });
  }

  // The terminal, if this socket is the one attached to it; a taken socket's
  // late frames do nothing.
  function attachedTo(id: string, socket: TerminalSocket): Terminal | undefined {
    const terminal = terminals.get(id);
    return terminal?.attached?.socket === socket ? terminal : undefined;
  }

  function detach(id: string, socket: TerminalSocket): void {
    const terminal = attachedTo(id, socket);
    if (terminal) terminal.attached = undefined;
  }

  // Bun buffers what the program hasn't read; past the cap the input is
  // dropped, so a program that stops reading can't grow desk's memory.
  function input(id: string, socket: TerminalSocket, bytes: Uint8Array): void {
    const terminal = attachedTo(id, socket);
    if (!terminal || terminal.exit) return;
    if (terminal.unread + bytes.length > INPUT_CAP_BYTES) {
      send(terminal, JSON.stringify({ type: "dropped", bytes: bytes.length }));
      return;
    }
    terminal.unread += bytes.length;
    terminal.pty.write(bytes);
  }

  function inputRead(id: string): void {
    const terminal = terminals.get(id);
    if (terminal) terminal.unread = 0;
  }

  function ack(id: string, socket: TerminalSocket, bytes: number): void {
    const terminal = attachedTo(id, socket);
    if (!terminal?.attached) return;
    terminal.attached.unacked = Math.max(0, terminal.attached.unacked - bytes);
    pump(terminal);
  }

  // Bun's drain: the socket's queue went down.
  function drained(id: string, socket: TerminalSocket): void {
    const terminal = attachedTo(id, socket);
    if (terminal) pump(terminal);
  }

  // The size belongs to whoever is attached.
  function resize(id: string, socket: TerminalSocket, cols: number, rows: number): void {
    const terminal = attachedTo(id, socket);
    if (!terminal || terminal.exit) return;
    terminal.cols = cols;
    terminal.rows = rows;
    terminal.pty.resize(cols, rows);
  }

  return { create, list, close, endAll, attach, detach, input, ack, drained, resize };
}
