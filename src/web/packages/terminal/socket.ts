// The page's end of one terminal (docs/spec/terminal.md, decisions 3 and 4):
// its socket, the acks that keep a flood out of the page, and what the page
// should show when the socket closes. Nothing here draws; view.tsx does.
import { deskFetch, postJson } from "../../api.ts";
import { sessionToken } from "../../session.ts";

// desk's limits and close codes (src/http/terminals.ts and src/terminal/sessions.ts).
const FRAME_BYTES = 64 << 10;
const ACK_EVERY_BYTES = 64 << 10;
const FELL_BEHIND = 1013;
const SIGNED_OUT = 4401;
const NO_SUCH_TERMINAL = 4404;
// A socket that drops while its terminal still runs is opened again after these waits.
const RETRY_MS = [500, 1000, 2000, 5000];

export type TerminalStatus =
  | { kind: "connecting" }
  | { kind: "running" }
  | { kind: "exited"; code: number | null; signal: string | null }
  | { kind: "taken" }
  | { kind: "ended"; text: string }
  | { kind: "refused"; text: string }
  | { kind: "signed-out" }
  // Set by the view when xterm.js itself failed to load.
  | { kind: "unloaded"; text: string };

export type Notice = { kind: "skipped" | "dropped"; bytes: number };

// resync: how many bytes of replay follow ready or skipped, if desk says.
type DeskFrame =
  | { type: "ready"; cols: number; rows: number; title: string; state: "running" | "exited"; resync?: number }
  | { type: "exited"; code: number | null; signal: string | null }
  | { type: "taken" }
  | { type: "skipped"; bytes: number; resync?: number }
  | { type: "dropped"; bytes: number };

// What this needs of xterm.js's Terminal, so tests can pass a plain object.
export type Screen = { cols: number; rows: number; write(bytes: Uint8Array, done: () => void): void };
// title: the title desk holds for the terminal, said at each ready; the replay that follows can set a newer one.
type Handlers = { status(status: TerminalStatus): void; notice(notice: Notice): void; title?(title: string): void };
export type Attached = {
  input(data: string | Uint8Array<ArrayBuffer>): void;
  resize(cols: number, rows: number): void;
  // True while desk's replay of old output is still being written to the screen.
  isReplaying(): boolean;
  detach(): void;
};

// A browser can't put a header on a WebSocket, so the page's token goes in
// the URL's s parameter, as on the live socket (src/web/socket.ts).
function socketUrl(id: string): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(`${scheme}//${location.host}/api/terminals/${id}/socket`);
  const token = sessionToken();
  if (token !== null) url.searchParams.set("s", token);
  return url.href;
}

// Why a socket closed without saying, read from desk's list: a refused upgrade
// reaches the page only as a close before open.
export async function terminalState(id: string): Promise<"listed" | "gone" | "signed-out" | "unreachable" | { off: string }> {
  const res = await deskFetch("/api/terminals").catch(() => null);
  if (!res) return "unreachable";
  if (res.status === 401) return "signed-out";
  if (res.status === 403) return { off: await res.text() };
  if (!res.ok) return "unreachable";
  const list = (await res.json()) as { id: string }[];
  return list.some((terminal) => terminal.id === id) ? "listed" : "gone";
}

export function startTerminal(folder: string, cols: number, rows: number): Promise<{ id: string }> {
  return postJson("/api/terminals", { folder, cols, rows });
}

// Ends a terminal on desk. A terminal already gone answers 404, which is fine.
export async function endTerminal(id: string): Promise<void> {
  await deskFetch(`/api/terminals/${id}`, { method: "DELETE", headers: { "content-type": "application/json" } }).catch(() => null);
}

// Restart gives a tab a new terminal, but the tab's id lives in the panes'
// saved layout, which this package can't change. So the tab's first id maps
// to its newest, and a reload finds the restarted terminal, not the old one.
const RESTARTS = "desk.terminal.restarts";
const KEPT_RESTARTS = 20;

function readRestarts(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(RESTARTS) ?? "{}");
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export function restartedAs(tab: string): string {
  const id = readRestarts()[tab];
  return typeof id === "string" ? id : tab;
}

// The tab a listed terminal is shown in: the tab whose restarts ended at it, or its own id.
export function tabOf(id: string): string {
  const tab = Object.entries(readRestarts()).find(([, newest]) => newest === id);
  return tab ? tab[0] : id;
}

export function rememberRestart(tab: string, id: string): void {
  const restarts = readRestarts();
  delete restarts[tab];
  restarts[tab] = id;
  const kept = Object.entries(restarts).slice(-KEPT_RESTARTS);
  localStorage.setItem(RESTARTS, JSON.stringify(Object.fromEntries(kept)));
}

const defaultAfter = (ms: number, run: () => void) => void setTimeout(run, ms);

// Opens the terminal's socket and keeps it open until detach: desk's output is
// written to the screen and acknowledged once written, so desk never has more
// than its window waiting in the page.
export function attachTerminal(id: string, screen: Screen, on: Handlers, after = defaultAfter): Attached {
  const encoder = new TextEncoder();
  let socket: WebSocket | null = null;
  let detached = false;
  let failures = 0;
  // xterm.js answers every terminal query it parses (cursor position, device
  // attributes, colours), the replayed ones too, and an answer to an old query
  // would reach the program as if typed. So input waits until this socket's
  // replay is written: bytes received, written, and where the replay ends.
  let received = 0;
  let shown = 0;
  let replayEnd = 0;

  function open(): void {
    const ws = new WebSocket(socketUrl(id));
    ws.binaryType = "arraybuffer";
    socket = ws;
    received = 0;
    shown = 0;
    replayEnd = 0;
    let taken = false;
    // Written into the screen but not yet acknowledged to desk.
    let written = 0;

    function onWritten(bytes: number): void {
      if (socket !== ws) return;
      shown += bytes;
      written += bytes;
      if (written < ACK_EVERY_BYTES) return;
      ws.send(JSON.stringify({ type: "ack", bytes: written }));
      written = 0;
    }

    function onFrame(frame: DeskFrame): void {
      if (frame.type === "ready") {
        failures = 0;
        on.title?.(frame.title);
        replayEnd = received + (frame.resync ?? 0);
        if (frame.state === "running") on.status({ kind: "running" });
        // The size belongs to whoever is attached; desk keeps the last page's until told.
        const isResized = frame.cols !== screen.cols || frame.rows !== screen.rows;
        if (isResized) ws.send(JSON.stringify({ type: "resize", cols: screen.cols, rows: screen.rows }));
        return;
      }
      if (frame.type === "exited") return on.status({ kind: "exited", code: frame.code, signal: frame.signal });
      if (frame.type === "taken") {
        taken = true;
        return on.status({ kind: "taken" });
      }
      if (frame.type === "skipped") replayEnd = received + (frame.resync ?? 0);
      on.notice({ kind: frame.type, bytes: frame.bytes });
    }

    ws.onmessage = (message: MessageEvent) => {
      if (typeof message.data === "string") return onFrame(JSON.parse(message.data) as DeskFrame);
      const bytes = new Uint8Array(message.data as ArrayBuffer);
      received += bytes.length;
      screen.write(bytes, () => onWritten(bytes.length));
    };
    ws.onclose = (event: CloseEvent) => {
      if (socket === ws) socket = null;
      if (detached || taken) return;
      closed(event.code);
    };
  }

  function closed(code: number): void {
    if (code === FELL_BEHIND) return open();
    if (code === SIGNED_OUT) return on.status({ kind: "signed-out" });
    if (code === NO_SUCH_TERMINAL) return on.status({ kind: "ended", text: "Ended when desk stopped" });
    // desk closes with 1000 when the terminal is closed, from any tab or by the switch.
    if (code === 1000) return on.status({ kind: "ended", text: "Ended" });
    void check();
  }

  async function check(): Promise<void> {
    const state = await terminalState(id);
    if (detached) return;
    if (state === "gone") return on.status({ kind: "ended", text: "Ended when desk stopped" });
    if (state === "signed-out") return on.status({ kind: "signed-out" });
    if (typeof state === "object") return on.status({ kind: "refused", text: state.off });
    on.status({ kind: "connecting" });
    const wait = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]!;
    failures += 1;
    after(wait, () => {
      if (!detached) open();
    });
  }

  function isReplaying(): boolean {
    return shown < replayEnd;
  }

  // A paste can be megabytes; desk closes the socket on a frame over 64 KB.
  // Keys pressed during a replay (well under a second) are dropped with its answers.
  function input(data: string | Uint8Array<ArrayBuffer>): void {
    const isOpen = socket !== null && socket.readyState === WebSocket.OPEN;
    if (!isOpen || isReplaying()) return;
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    for (let at = 0; at < bytes.length; at += FRAME_BYTES) socket!.send(bytes.subarray(at, at + FRAME_BYTES));
  }

  function resize(cols: number, rows: number): void {
    const isOpen = socket !== null && socket.readyState === WebSocket.OPEN;
    if (isOpen) socket!.send(JSON.stringify({ type: "resize", cols, rows }));
  }

  // The terminal keeps running on desk; showing it again attaches and resyncs.
  function detach(): void {
    detached = true;
    socket?.close(1000, "Hidden");
    socket = null;
  }

  on.status({ kind: "connecting" });
  open();
  return { input, resize, isReplaying, detach };
}
