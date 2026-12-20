// The terminal's flood bench (docs/spec/terminal.md, decision 10). A shell
// floods 200 MB at full speed into a terminal tab while a fake-model chat
// streams beside it; it measures what the chat feels, and how fast Ctrl+C
// is felt. It is not part of `bun test` (the name has no ".test."), because
// it moves hundreds of megabytes; run it on demand:
//   bun test/terminal/flood.bench.ts [--mb 200] [--secs 20] [--rounds 4] [--small] [--out file]
// The shell floods --mb at a time, again and again, for at least --secs, so a
// fast machine (a flood of 200 MB can take 2 s) is still measured for long
// enough. --small is 20 MB, 5 s and 2 rounds: a check that the bench works.
//
// Targets, from decision 10: the loop's delay p99 under 20 ms, the gap between
// a chat's live.text frames p95 under 50 ms, and Ctrl+C stopping the flood on
// screen within 300 ms. A miss is printed as MISS and ends the run with code 1.
//
// Three processes, so the clients' work never lands on desk's event loop or
// on each other's: the driver (this file, the chat's page and the timer), a
// desk that serves a chat and a terminal ("serve"), and a terminal page that
// acks as xterm.js would ("page"). One file, three modes, picked by the first
// argument.
import { Database } from "bun:sqlite";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildDesk, tempFolder } from "../../bench/isolation/desk.ts";
import { percentile, type Summary } from "../../bench/isolation/probe.ts";
import type { SocketData } from "../../src/http/sockets.ts";

const TARGETS = { loopDelayP99Ms: 20, frameGapP95Ms: 50, ctrlCMs: 300 };
const ACK_EVERY_BYTES = 64 * 1024;
const MB = 1_000_000;

type Conn = { host: string; headers: Record<string, string> };
type Desks = { chat: Conn; term: Conn };
// One line a page prints: its type, when (Date.now()), and numbers.
type Line = { type: string; at: number; [key: string]: any };
type ShellKind = "fake" | "yes";

// The fake model streams a long reply at a steady pace (a real model's pace
// is slower), so a stall shows as a gap between frames.
const CHAT_REPLY = { text: "lorem ipsum dolor sit amet ".repeat(1500), chunks: 400, delayMs: 5 };

// ---------------------------------------------------------------- serve ----

// A desk in its own process, wired as serve.ts wires the chat's and the
// terminal's routes. Two listeners rather than serve.ts's one (the chat's
// bench desk owns its server), but one process and so one event loop, which
// is what the bench measures. The terminal's socket handler still goes
// through createSockets, so its 128 KB and 16 MB limits apply.
async function serve(shell: ShellKind) {
  await import("../leash.ts");
  const root = tempFolder("desk-flood-");
  process.env.DESK_HOME = join(root, "home");
  process.on("exit", () => rmSync(root, { recursive: true, force: true }));
  const desk = await buildDesk({ root, script: () => CHAT_REPLY });

  const { createGuard, guardMigrations } = await import("../../src/http/guard.ts");
  const { createTerminalRoutes } = await import("../../src/http/terminals.ts");
  const { createSockets } = await import("../../src/http/sockets.ts");
  const { migrate } = await import("../../src/store/db.ts");
  const { coreMigrations } = await import("../../src/store/events.ts");

  const permissionsFile = join(root, "permissions.json");
  writeFileSync(permissionsFile, JSON.stringify({ rules: [], terminal: { on: true } }));
  const db = new Database(":memory:", { strict: true });
  migrate(db, [...coreMigrations, ...guardMigrations]);
  const borrowed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = borrowed.port!;
  borrowed.stop(true);
  const guard = createGuard({ port, db });
  // `yes` dies on Ctrl+C because the PTY's own line discipline sends it SIGINT; the
  // fake shell reads its PTY raw, as a full-screen program does, so it can't show that.
  const argv = shell === "yes" ? ["/bin/sh", "-c", "yes zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"] : [process.execPath, join(import.meta.dir, "fake-shell.ts")];
  const terminals = createTerminalRoutes({ guard, defaults: { workspace: join(root, "workspace") }, permissionsFile, argv: () => argv, log: () => {}, isDev: false });
  Bun.serve<SocketData>({ hostname: "127.0.0.1", port, routes: terminals.routes, websocket: createSockets({ live: {}, terminal: terminals.websocket }), fetch: () => new Response("Not found", { status: 404 }) });
  const tokens = guard.redeem(guard.newSetupCode())!;
  const termHost = `127.0.0.1:${port}`;
  const term = { host: termHost, headers: { host: termHost, origin: `http://${termHost}`, cookie: `desk_session_${port}=${tokens.cookie}`, "x-desk-session": tokens.page } };
  const chat = { host: desk.host, headers: desk.headers };
  console.log(JSON.stringify({ chat, term } satisfies Desks));
}

// ----------------------------------------------------------------- page ----

// A terminal tab as the browser runs it: it acks every 64 KB it has taken in,
// and says what it saw as one JSON line a second on stdout.
async function page(mode: "flood" | "ctrlc", term: Conn, floodBytes: number, floodSecs: number) {
  const say = (line: object) => console.log(JSON.stringify(line));
  const created = await fetch(`http://${term.host}/api/terminals`, { method: "POST", headers: { ...term.headers, "content-type": "application/json" }, body: JSON.stringify({ cols: 120, rows: 40 }) });
  if (!created.ok) throw new Error(`POST /api/terminals: ${created.status} ${await created.text()}`);
  const { id } = (await created.json()) as { id: string };
  // Bun's WebSocket accepts headers; its types only describe the browser constructor.
  const ws = new WebSocket(`ws://${term.host}/api/terminals/${id}/socket`, { headers: term.headers } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  let received = 0;
  let unacked = 0;
  let lastFrameAt = 0;
  let skipped = 0;
  let exited = false;
  let firstOutput = "";
  ws.onmessage = (event) => {
    if (typeof event.data === "string") {
      const frame = JSON.parse(event.data) as { type: string };
      if (frame.type === "skipped") skipped++;
      if (frame.type === "exited") exited = true;
      return;
    }
    const bytes = (event.data as ArrayBuffer).byteLength;
    received += bytes;
    unacked += bytes;
    lastFrameAt = performance.now();
    if (firstOutput.length < 200) firstOutput += new TextDecoder().decode(event.data as ArrayBuffer);
    if (unacked >= ACK_EVERY_BYTES) {
      ws.send(JSON.stringify({ type: "ack", bytes: unacked }));
      unacked = 0;
    }
  };
  await new Promise((resolve) => (ws.onopen = resolve));
  ws.onclose = (event) => {
    console.error(`the terminal socket closed: ${event.code} ${event.reason}`);
    process.exit(1);
  };
  const until = async (isDone: () => boolean, what: string, timeoutMs: number) => {
    const deadline = performance.now() + timeoutMs;
    while (!isDone()) {
      if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(2);
    }
  };

  if (mode === "flood") {
    await until(() => firstOutput.includes("READY"), "the fake shell", 30_000);
    const startedAt = Date.now();
    say({ type: "started", at: startedAt });
    let flooded = 0;
    let floods = 0;
    let isQuiet = false;
    while (!isQuiet && (floods === 0 || Date.now() - startedAt < floodSecs * 1000)) {
      const before = received;
      // Keys are binary frames; a text frame is a resize or an ack.
      ws.send(new TextEncoder().encode(`flood ${floodBytes}\r`));
      // A flood's end: all its bytes, or (if the ring skipped some) 2 s of quiet.
      const gotQuiet = () => received - before > 0 && performance.now() - lastFrameAt > 2000;
      await until(() => received - before >= floodBytes || gotQuiet(), "the flood", 300_000);
      isQuiet = gotQuiet();
      flooded += received - before;
      floods++;
    }
    const ms = Date.now() - startedAt;
    say({ type: "done", at: Date.now(), floods, mb: flooded / MB, ms, mbPerSecond: flooded / MB / (ms / 1000), skipped });
  } else {
    await until(() => received >= 5 * MB, "the flood to get going", 30_000);
    const pressedAt = performance.now();
    ws.send(new Uint8Array([3]));
    // Gone when the shell's exit arrives, or no output for 200 ms (under the 300 ms target).
    await until(() => exited || performance.now() - lastFrameAt > 200, "the flood to stop", 30_000);
    say({ type: "done", ctrlCMs: Math.max(0, lastFrameAt - pressedAt), exited });
  }
  ws.close();
  process.exit(0);
}

// --------------------------------------------------------------- driver ----

async function startDesk(shell: ShellKind): Promise<{ child: ReturnType<typeof Bun.spawn>; desks: Desks }> {
  const child = Bun.spawn([process.execPath, import.meta.path, "serve", shell], { stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("the bench desk exited before it was ready");
    text += new TextDecoder().decode(value);
  }
  return { child, desks: JSON.parse(text.split("\n")[0]!) as Desks };
}

// A page's lines, as they arrive. line() fails once the page has exited
// without the line, however it died: a signal leaves exitCode null, so the
// exit is read from `exited`, which settles for both.
export function readLines(child: { stdout: ReadableStream<Uint8Array>; exited: Promise<number> }) {
  const lines: Line[] = [];
  const waiters: (() => void)[] = [];
  let exitCode: number | undefined;
  child.exited.then((code) => {
    exitCode = code;
    for (const wake of waiters.splice(0)) wake();
  });
  (async () => {
    let buffered = "";
    for await (const chunk of child.stdout) {
      buffered += new TextDecoder().decode(chunk);
      const parts = buffered.split("\n");
      buffered = parts.pop()!;
      for (const part of parts) lines.push(JSON.parse(part));
      for (const wake of waiters.splice(0)) wake();
    }
    for (const wake of waiters.splice(0)) wake();
  })();
  async function line(type: string): Promise<Line> {
    while (true) {
      const found = lines.find((candidate) => candidate.type === type);
      if (found) return found;
      if (exitCode !== undefined) throw new Error(`the terminal page exited without a "${type}" line (code ${exitCode})`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 200);
      });
    }
  }
  return { line };
}

function startPage(mode: "flood" | "ctrlc", desks: Desks, floodBytes: number, floodSecs: number) {
  const child = Bun.spawn([process.execPath, import.meta.path, "page", mode, JSON.stringify(desks.term), String(floodBytes), String(floodSecs)], { stdout: "pipe", stderr: "inherit" });
  return { child, line: readLines(child).line };
}

// The chat's page: one live socket, and replies one after another. Returns
// the gap between consecutive live.text frames of one reply, in ms.
async function chatClient(chat: Conn) {
  const api = async (path: string, body?: unknown) => {
    const init = body === undefined ? { headers: chat.headers } : { method: "POST", headers: { ...chat.headers, "content-type": "application/json" }, body: JSON.stringify(body) };
    const res = await fetch(`http://${chat.host}${path}`, init);
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return res.json() as Promise<any>;
  };
  const thread: string = (await api("/api/threads", { title: "chat" })).id;
  // Each gap with the wall-clock time it ended, so a phase can keep only its own.
  const gaps: { at: number; ms: number }[] = [];
  let lastFrameAt: number | undefined;
  let replyEnded = () => {};
  // Bun's WebSocket accepts headers; its types only describe the browser constructor.
  const ws = new WebSocket(`ws://${chat.host}/api/live`, { headers: chat.headers } as unknown as string[]);
  ws.onmessage = (event) => {
    const data = String(event.data);
    if (data.startsWith('{"type":"live.text"')) {
      const now = performance.now();
      if (lastFrameAt !== undefined) gaps.push({ at: Date.now(), ms: now - lastFrameAt });
      lastFrameAt = now;
      return;
    }
    // A reply's events are small, but its final text isn't: only the end is parsed.
    if (data.length > 2000 || !data.includes("execution.ended")) return;
    replyEnded();
  };
  await new Promise((resolve) => (ws.onopen = resolve));
  ws.send(JSON.stringify({ type: "hello", after: 0 }));

  let sent = 0;
  async function reply() {
    lastFrameAt = undefined;
    const ended = new Promise<void>((resolve) => (replyEnded = resolve));
    await api(`/api/threads/${thread}/messages`, { text: "tell me a lot", clientId: `c${sent++}` });
    await ended;
  }
  return { reply, gaps, stop: () => ws.close() };
}

type Gaps = { n: number; p50: number; p95: number; max: number };
type Phase = { gap: Gaps; loop: Summary; replies: number };

function summarizeGaps(values: number[]): Gaps {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted.at(-1) ?? 0 };
}

// A chat that is already warm, replying back to back: at least `minReplies`,
// then until `ends` settles. The loop's delay is read the moment `ends`
// settles, and only the gaps inside [from, to] count, so the reply that
// straddles the end of a flood doesn't dilute it.
export async function measureChat(desks: Desks, minReplies: number, window?: { from: number; ends: Promise<{ at: number }> }): Promise<Phase> {
  // The page may die while the chat warms up; a rejection with no handler yet would be unhandled.
  window?.ends.catch(() => {});
  const client = await chatClient(desks.chat);
  await client.reply();
  client.gaps.length = 0;
  const statsUrl = `http://${desks.chat.host}/bench/stats`;
  const readLoop = async () => ((await (await fetch(statsUrl, { headers: desks.chat.headers })).json()) as { delay: Summary }).delay;
  await fetch(`${statsUrl}?reset`, { headers: desks.chat.headers });
  let isOver = window === undefined;
  let end: { at: number; loop: Summary } | undefined;
  // If the flood's page dies, the phase ends with its error instead of replying forever.
  let failed: unknown;
  window?.ends.then(
    async ({ at }) => {
      end = { at, loop: await readLoop() };
      isOver = true;
    },
    (error) => {
      failed = error;
      isOver = true;
    },
  );
  let replies = 0;
  while (replies < minReplies || !isOver) {
    await client.reply();
    replies++;
  }
  client.stop();
  if (failed) throw failed;
  const loop = end?.loop ?? (await readLoop());
  const kept = client.gaps.filter((gap) => gap.at >= (window?.from ?? 0) && gap.at <= (end?.at ?? Infinity));
  return { gap: summarizeGaps(kept.map((gap) => gap.ms)), loop, replies };
}

const ms = (value: number) => `${value.toFixed(1)} ms`;
const verdict = (value: number, target: number) => (value <= target ? "ok" : `MISS (target ${target} ms)`);

async function drive(floodMb: number, floodSecs: number, rounds: number, out?: string) {
  const floodBytes = floodMb * MB;
  const left: { kill: () => void }[] = [];
  const cleanUp = () => left.forEach((child) => child.kill());
  process.once("exit", cleanUp);
  try {
    const flooded = await startDesk("fake");
    left.push(flooded.child);
    const quiet = await measureChat(flooded.desks, rounds);

    const flooder = startPage("flood", flooded.desks, floodBytes, floodSecs);
    left.push(flooder.child);
    const started = await flooder.line("started");
    const busy = await measureChat(flooded.desks, 1, { from: started.at, ends: flooder.line("done") });
    const flood = await flooder.line("done");
    flooded.child.kill();

    const stopped = await startDesk("yes");
    left.push(stopped.child);
    const stopper = startPage("ctrlc", stopped.desks, 0, 0);
    left.push(stopper.child);
    // The chat streams beside the flood while Ctrl+C is pressed, as G477 does.
    const chatDuringCtrlC = measureChat(stopped.desks, 1, { from: 0, ends: stopper.line("done") });
    const ctrlC = await stopper.line("done");
    await chatDuringCtrlC;
    stopped.child.kill();

    const result = { floodMb, floodSecs, rounds, flood, quiet, busy, ctrlCMs: ctrlC.ctrlCMs as number, targets: TARGETS };
    console.log(`flood: ${flood.floods} x ${floodMb} MB = ${flood.mb.toFixed(0)} MB in ${(flood.ms / 1000).toFixed(1)} s (${flood.mbPerSecond.toFixed(0)} MB/s), ring skipped ${flood.skipped} times`);
    console.log(`chat gaps measured: ${quiet.gap.n} alone (${quiet.replies} replies), ${busy.gap.n} during the flood (${busy.replies} replies)`);
    console.log(`loop delay p99     alone ${ms(quiet.loop.p99)}   flooded ${ms(busy.loop.p99)}   ${verdict(busy.loop.p99, TARGETS.loopDelayP99Ms)}`);
    console.log(`live.text gap p95  alone ${ms(quiet.gap.p95)}   flooded ${ms(busy.gap.p95)}   ${verdict(busy.gap.p95, TARGETS.frameGapP95Ms)}`);
    console.log(`Ctrl+C stops the flood on screen in ${ms(result.ctrlCMs)}   ${verdict(result.ctrlCMs, TARGETS.ctrlCMs)}`);
    if (out) writeFileSync(out, JSON.stringify(result, null, 2));
    const missed = busy.loop.p99 > TARGETS.loopDelayP99Ms || busy.gap.p95 > TARGETS.frameGapP95Ms || result.ctrlCMs > TARGETS.ctrlCMs;
    process.exitCode = missed ? 1 : 0;
  } finally {
    process.off("exit", cleanUp);
    cleanUp();
  }
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true, options: { mb: { type: "string" }, secs: { type: "string" }, rounds: { type: "string" }, small: { type: "boolean" }, out: { type: "string" } } });
  const [mode, ...rest] = positionals;
  if (mode === "serve") await serve(rest[0] as ShellKind);
  else if (mode === "page") await page(rest[0] as "flood" | "ctrlc", JSON.parse(rest[1]!) as Conn, Number(rest[2]), Number(rest[3]));
  else await drive(Number(values.mb ?? (values.small ? 20 : 200)), Number(values.secs ?? (values.small ? 5 : 20)), Number(values.rounds ?? (values.small ? 2 : 4)), values.out);
}
