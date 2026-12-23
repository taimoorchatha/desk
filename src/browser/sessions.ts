// One browser per chat (docs/spec/browser.md, "How it works" and "When the
// browser closes"). Each chat's host runs inside the sandbox with the chat's
// browser policy; desk sends it one JSON request per line and treats every line
// it sends back as untrusted: checked with zod, capped at 1 MB, and answered in
// time, or the host is killed. At most 3 are open, and 10 idle minutes close one.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";
import type { BrowserView } from "../types.ts";
import { browserPolicy, browsersFolder, defaultPolicy, killTree, sandboxedSpawn, startedUnsandboxed, threadTempDir, unsandboxedBy } from "../sandbox/index.ts";
import { allowedEnv } from "../tools/run-command.ts";
import { defaultHostArgv } from "./dev-host.ts";
import { endLeftoverHosts, identityOf, writeHostEntries } from "./host-pids.ts";
import { chromiumPath, installed } from "./install.ts";
import type { OwnerInput } from "./owner-input.ts";
import { cleanUrl } from "./page-text.ts";

// network is whether this call needs it; readEnvFiles and localPorts are the owner's.
export interface BrowserChat {
  thread: string;
  workspace: string;
  network: boolean;
  readEnvFiles: boolean;
  localPorts: number[];
  signal?: AbortSignal; // Stop: ends a wait while the owner has the browser
}

// note is for the chat's next result: why its browser is a new, empty one.
export type CallResult = { ok: true; result: Record<string, unknown>; note?: string } | { ok: false; error: string; note?: string };

// Gets a view a second while watched, and null when the browser closes.
export type Watcher = (view: BrowserView | null) => void;

export interface SessionOptions {
  hostArgv?: () => Promise<string[]>;
  chromium?: string;
  pidFile?: string;
  navigateMs?: number;
  callMs?: number;
  idleMs?: number;
  maxOpen?: number;
}

export interface Sessions {
  call(chat: BrowserChat, op: string, args: object): Promise<CallResult>;
  close(thread: string, reason: string): Promise<void>;
  closeAll(): Promise<void>;
  hostPid(thread: string): number | undefined;
  hasNetwork(thread: string): boolean;
  // A watcher keeps the chat's browser from idling out; undefined stops watching.
  watch(thread: string, watcher: Watcher | undefined): void;
  // The owner's turn (#109). Each returns why it was refused, or nothing.
  // onHeld runs whenever an agent call starts waiting for the owner.
  takeOver(thread: string, onHeld: () => void): Promise<string | undefined>;
  handBack(thread: string): Promise<string | undefined>;
  input(thread: string, input: OwnerInput): Promise<CallResult>;
  ownerHas(thread: string): boolean;
  // Waits out the owner's turn, as every agent call does; returns why it
  // stopped early (Stop), or nothing.
  waitForOwner(thread: string, signal: AbortSignal | undefined): Promise<string | undefined>;
  // Keeps the chat's browser open while the agent's take-over ask waits for
  // the owner; call the function it returns once the ask is answered.
  hold(thread: string): () => void;
}

const MAX_LINE = 1_000_000;
// Time for the host to close Chromium itself once its stdin ends.
const CLOSE_GRACE_MS = 3_000;
const NOT_INSTALLED = "The browser isn't installed. The owner can install it in Settings → Browser.";
const RESTARTED = "The browser restarted with the network, which closed its tabs; this is a new, empty one.";
const NO_BROWSER = "No browser is open in this chat.";
const NOT_TAKEN = "The owner hasn't taken over this chat's browser.";
const STOPPED_WAITING = "The chat was stopped while the owner had the browser.";
// Only the owner's routes send these; an agent's call never can.
const OWNER_OPS = new Set(["owner", "input"]);
const RESTARTED_SETTINGS = "The browser restarted under new settings (the workspace, .env files or local ports), which closed its tabs; this is a new, empty one.";
const RESTARTED_SANDBOX = "The browser restarted because the sandbox was turned on or off, which closed its tabs; this is a new, empty one.";

const reply = z.union([
  z.object({ id: z.number().int(), ok: z.literal(true), result: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ id: z.number().int(), ok: z.literal(false), error: z.string().max(10_000) }).strict(),
  z
    .object({
      event: z.literal("frame"),
      jpeg: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/),
      tabs: z.array(z.object({ id: z.string().regex(/^t\d{1,6}$/), url: z.string().max(5_000), title: z.string().max(1_000) }).strict()).max(10),
      current: z.string().max(10),
    })
    .strict(),
]);

// Named through sandboxedSpawn: test/sandbox/audit.test.ts refuses Node's
// process module anywhere outside src/sandbox/, even for a type.
type ChildProcess = ReturnType<typeof sandboxedSpawn>;

interface Host {
  thread: string;
  child: ChildProcess;
  network: boolean;
  workspace: string;
  readEnvFiles: boolean;
  localPorts: number[];
  unsandboxed: boolean; // started with the sandbox off
  pending: Map<number, (result: CallResult) => void>;
  // The last request in line; the next is written only once it is settled.
  queue: Promise<unknown>;
  nextId: number;
  calls: number; // in flight or waiting their turn; idle only at none
  lastUsed: number;
  idle?: ReturnType<typeof setTimeout>;
  grace?: ReturnType<typeof setTimeout>;
  exited: boolean;
  gone: Promise<void>;
}

// The owner has the chat's browser: the agent's calls wait for ended.
interface OwnerTurn {
  ended: Promise<void>;
  end: () => void;
  onHeld: () => void;
}

// True when Stop came first.
function waitForTurn(turn: OwnerTurn, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => resolve(true);
    signal?.addEventListener("abort", onAbort, { once: true });
    void turn.ended.then(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    });
  });
}

// Where the owner left the agent, without the query or fragment, which hold
// what a sign-in sends back and what the owner searched for.
const handBackNote = (url: string | undefined) => (url ? `The owner used the browser: now on ${cleanUrl(url.split(/[?#]/, 1)[0]!)}` : "The owner used the browser.");
const tabUrl = z.object({ tab: z.object({ url: z.string().max(5_000) }).nullable() });

function closedNote(reason: string): string {
  const why = reason === "room" ? "to make room" : `(${reason})`;
  return `The browser was closed ${why}; this is a new, empty one.`;
}

export function createSessions(options: SessionOptions = {}): Sessions {
  const hostArgv = options.hostArgv ?? defaultHostArgv;
  const navigateMs = options.navigateMs ?? 30_000;
  const callMs = options.callMs ?? 10_000;
  const idleMs = options.idleMs ?? 10 * 60_000;
  const maxOpen = options.maxOpen ?? 3;
  const pidFile = process.platform === "darwin" ? (options.pidFile ?? join(config.home, "browser-hosts.json")) : undefined;
  const hosts = new Map<string, Host>();
  const opening = new Map<string, Promise<Host | string>>();
  const notes = new Map<string, string>();
  const pids = new Map<number, string>();
  const watchers = new Map<string, Watcher>();
  const owners = new Map<string, OwnerTurn>();
  const holds = new Map<string, number>(); // asks waiting, by thread
  if (pidFile) endLeftoverHosts(pidFile);

  const savePids = () => pidFile && writeHostEntries(pidFile, [...pids].map(([pid, identity]) => ({ pid, identity })));

  // Forgets the host and fails its calls. Ending the process is the caller's.
  function drop(host: Host, error: string, note: string | undefined) {
    if (hosts.get(host.thread) !== host) return;
    hosts.delete(host.thread);
    clearTimeout(host.idle);
    if (note) notes.set(host.thread, note);
    endTurn(host.thread);
    watchers.get(host.thread)?.(null);
    for (const settle of host.pending.values()) settle({ ok: false, error });
    host.pending.clear();
  }

  // Never once it has exited: by then its pid may name another program.
  function kill(host: Host) {
    if (!host.exited && host.child.pid !== undefined) killTree(host.child.pid);
  }

  function killNow(host: Host, error: string, note: string) {
    drop(host, error, note);
    kill(host);
  }

  // The end of stdin lets the host close Chromium and its profile itself.
  function stopGently(host: Host, error: string, note: string | undefined): Promise<void> {
    drop(host, error, note);
    if (host.exited) return host.gone;
    host.child.stdin!.end();
    host.grace = setTimeout(() => kill(host), CLOSE_GRACE_MS);
    return host.gone;
  }

  // The host answers one request at a time, in order. Each request waits here
  // for the one before it, so its time limit counts only its own work.
  function send(host: Host, op: string, args: object, ms: number): Promise<CallResult> {
    const turn = host.queue.then(() => write(host, op, args, ms));
    host.queue = turn;
    return turn;
  }

  // A host that is still open settles every call: by its reply, its time
  // limit, or drop.
  function write(host: Host, op: string, args: object, ms: number): Promise<CallResult> {
    if (hosts.get(host.thread) !== host) return Promise.resolve({ ok: false, error: "The browser was closed." });
    const id = host.nextId++;
    return new Promise((resolve) => {
      const seconds = ms / 1000;
      const timer = setTimeout(() => killNow(host, `The browser didn't answer within ${seconds} s, so desk closed it.`, closedNote(`it didn't answer within ${seconds} s`)), ms);
      host.pending.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      host.child.stdin!.write(`${JSON.stringify({ id, op, args })}\n`);
    });
  }

  function unreadable(host: Host) {
    killNow(host, "The browser sent desk a reply it couldn't read, so desk closed it.", closedNote("it sent a reply desk couldn't read"));
  }

  // Returns false once the host is closed, so the rest of its output is ignored.
  function take(host: Host, line: string): boolean {
    let parsed: z.infer<typeof reply>;
    try {
      parsed = reply.parse(JSON.parse(line));
    } catch {
      unreadable(host);
      return false;
    }
    if ("event" in parsed) {
      const { jpeg, tabs, current } = parsed;
      const owner = owners.has(host.thread) ? { owner: true as const } : {};
      watchers.get(host.thread)?.({ jpeg, tabs, current, network: host.network, ...owner });
      return true;
    }
    const settle = host.pending.get(parsed.id);
    if (!settle) {
      unreadable(host);
      return false;
    }
    host.pending.delete(parsed.id);
    settle(parsed.ok ? { ok: true, result: parsed.result } : { ok: false, error: parsed.error });
    return true;
  }

  function track(chat: BrowserChat, child: ChildProcess): Host {
    let ended = () => {};
    const gone = new Promise<void>((resolve) => (ended = resolve));
    const { thread, network, workspace, readEnvFiles, localPorts } = chat;
    const unsandboxed = startedUnsandboxed(child.pid);
    const host: Host = { thread, child, network, workspace, readEnvFiles, localPorts, unsandboxed, pending: new Map(), queue: Promise.resolve(), nextId: 1, calls: 0, lastUsed: performance.now(), exited: false, gone };
    let buffer = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (text: string) => {
      if (hosts.get(host.thread) !== host) return;
      buffer += text;
      for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line.length > MAX_LINE) return unreadable(host);
        if (!take(host, line)) return;
      }
      if (buffer.length > MAX_LINE) unreadable(host);
    });
    // Chromium's own messages; nothing desk acts on.
    child.stderr!.resume();
    // Writing to a host that has exited fails with EPIPE; its exit reports it.
    child.stdin!.on("error", () => {});
    const onEnd = () => {
      host.exited = true;
      clearTimeout(host.grace);
      drop(host, "The browser stopped.", closedNote("it stopped"));
      if (child.pid !== undefined && pids.delete(child.pid)) savePids();
      ended();
    };
    child.once("exit", onEnd);
    child.once("error", onEnd);
    hosts.set(chat.thread, host);
    return host;
  }

  // The host idle longest goes first; one in the middle of a call only if all
  // are. Never one the owner has or is asked to take over: with only those
  // open, returns why no browser can open.
  function makeRoom(): string | undefined {
    while (hosts.size >= maxOpen) {
      const closable = [...hosts.values()].filter((host) => !owners.has(host.thread) && !holds.has(host.thread));
      if (closable.length === 0) return `desk keeps at most ${maxOpen} browsers open, and the owner has or is asked to take over each of them, so desk opened no other. Try again once the owner hands one back.`;
      const idle = closable.filter((host) => host.pending.size === 0);
      const candidates = idle.length > 0 ? idle : closable;
      const oldest = candidates.reduce((a, b) => (b.lastUsed < a.lastUsed ? b : a));
      void stopGently(oldest, "The browser was closed to make room for another chat's.", closedNote("room"));
    }
    return undefined;
  }

  async function launch(chat: BrowserChat): Promise<Host | string> {
    const chromium = options.chromium ?? (installed() ? chromiumPath() : undefined);
    if (!chromium) return NOT_INSTALLED;
    let host: Host;
    let workspace: string;
    try {
      const argv = await hostArgv();
      const tmp = threadTempDir(chat.thread);
      const policy = browserPolicy(defaultPolicy(chat.workspace, tmp, chat.network, chat.readEnvFiles), chat.localPorts);
      workspace = policy.workspace;
      // Never the workspace or the temp folder: Bun reads .env and bunfig.toml
      // from its working folder, and a command could leave either there.
      const cwd = browsersFolder();
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      // Chromium makes its temporary files in MAC_CHROMIUM_TMPDIR, not TMPDIR;
      // outside the chat's folder the sandbox refuses them and downloads fail.
      const env = { ...allowedEnv(), TMPDIR: tmp, MAC_CHROMIUM_TMPDIR: tmp };
      const noRoom = makeRoom();
      if (noRoom) return noRoom;
      host = track(chat, sandboxedSpawn(argv, policy, { cwd, env, stdin: "pipe" }));
    } catch (err) {
      return `desk couldn't start the browser: ${(err as Error).message}`;
    }
    // A failed start returns its error; it leaves no note of a browser it never opened.
    const earlierNote = notes.get(chat.thread);
    const started = await send(host, "start", { chromium, workspace, readEnvFiles: chat.readEnvFiles, localPorts: chat.localPorts }, navigateMs);
    if (!started.ok) {
      void stopGently(host, started.error, undefined);
      if (earlierNote) notes.set(chat.thread, earlierNote);
      else notes.delete(chat.thread);
      return started.error;
    }
    // Recorded after the first reply: by then the pid runs the host, not sandbox-exec.
    const identity = host.child.pid === undefined ? undefined : identityOf(host.child.pid);
    if (identity && hosts.get(chat.thread) === host) {
      pids.set(host.child.pid!, identity);
      savePids();
    }
    if (watchers.has(chat.thread)) void send(host, "watch", { on: true }, callMs);
    return host;
  }

  // The sandbox fixes a process's policy when it starts, and the host its file
  // rules, so a call that needs other settings needs a new host. Returns the
  // note that tells the chat so.
  function restartNote(host: Host, chat: BrowserChat): string | undefined {
    const isSameSandbox = host.unsandboxed === (unsandboxedBy() !== undefined);
    if (!isSameSandbox) return RESTARTED_SANDBOX;
    if (chat.network && !host.network) return RESTARTED;
    const samePorts = host.localPorts.join() === chat.localPorts.join();
    const sameRules = host.workspace === chat.workspace && host.readEnvFiles === chat.readEnvFiles && samePorts;
    return sameRules ? undefined : RESTARTED_SETTINGS;
  }

  async function ready(chat: BrowserChat): Promise<Host | string> {
    const open = hosts.get(chat.thread);
    const restart = open && restartNote(open, chat);
    if (open && !restart) return open;
    if (open) void stopGently(open, "The browser restarted.", restart);
    let starting = opening.get(chat.thread);
    if (!starting) {
      starting = launch(chat).finally(() => opening.delete(chat.thread));
      opening.set(chat.thread, starting);
    }
    const host = await starting;
    // A call may have waited on a start with other settings.
    const mismatched = typeof host !== "string" && restartNote(host, chat) !== undefined;
    return mismatched ? ready(chat) : host;
  }

  // A new turn may start as one ends, so each is waited out.
  async function waitForOwner(thread: string, signal: AbortSignal | undefined): Promise<string | undefined> {
    for (let turn = owners.get(thread); turn; turn = owners.get(thread)) {
      turn.onHeld();
      if (await waitForTurn(turn, signal)) return STOPPED_WAITING;
    }
    return undefined;
  }

  async function call(chat: BrowserChat, op: string, args: object): Promise<CallResult> {
    if (OWNER_OPS.has(op)) return { ok: false, error: `${op} is the owner's alone.` };
    // Without a turn to wait for, the call reaches ready() before it yields,
    // so a close that comes right after it sees the browser start.
    const stopped = owners.has(chat.thread) ? await waitForOwner(chat.thread, chat.signal) : undefined;
    if (stopped) return { ok: false, error: stopped };
    const host = await ready(chat);
    // Kept until a browser opens, so the result that says so comes from a new one.
    if (typeof host === "string") return { ok: false, error: host };
    const note = notes.get(chat.thread);
    notes.delete(chat.thread);
    clearTimeout(host.idle);
    host.calls += 1;
    host.lastUsed = performance.now();
    const navigates = op === "navigate" || (op === "tabs" && "url" in args);
    const result = await send(host, op, args, navigates ? navigateMs : callMs);
    host.calls -= 1;
    host.lastUsed = performance.now();
    armIdle(host);
    return { ...result, note };
  }

  // Watched, the owner's, or waiting for the owner to take it over.
  const isKept = (thread: string) => watchers.has(thread) || owners.has(thread) || holds.has(thread);

  // Bound to this host, not the thread: it must never close a newer browser.
  // While someone watches, the timer starts again instead.
  function armIdle(host: Host) {
    const isIdle = hosts.get(host.thread) === host && host.calls === 0;
    if (!isIdle) return;
    clearTimeout(host.idle);
    host.idle = setTimeout(() => {
      if (isKept(host.thread)) return armIdle(host);
      void stopGently(host, "The browser was closed (idle).", closedNote("idle"));
    }, idleMs);
  }

  // A browser that opens later starts its frames as it starts (launch). The
  // idle time counts again from when watching ends.
  function watch(thread: string, watcher: Watcher | undefined) {
    const wasWatched = watchers.has(thread);
    if (watcher) watchers.set(thread, watcher);
    else watchers.delete(thread);
    const host = hosts.get(thread);
    const changed = wasWatched !== (watcher !== undefined);
    if (!host || !changed) return;
    void send(host, "watch", { on: watcher !== undefined }, callMs);
    if (!watcher) armIdle(host);
  }

  // A browser still starting is let finish first, so a close can't miss it.
  async function close(thread: string, reason: string): Promise<void> {
    await opening.get(thread);
    const host = hosts.get(thread);
    if (!host) return;
    await stopGently(host, `The browser was closed (${reason}).`, closedNote(reason));
  }

  async function closeAll(): Promise<void> {
    await Promise.all(opening.values());
    await Promise.all([...hosts.keys()].map((thread) => close(thread, "desk is closing it")));
  }

  function endTurn(thread: string) {
    owners.get(thread)?.end();
    owners.delete(thread);
  }

  // Only an open browser can be taken over; a call already sent finishes
  // first, since the host answers in order.
  async function takeOver(thread: string, onHeld: () => void): Promise<string | undefined> {
    await opening.get(thread);
    const host = hosts.get(thread);
    if (!host) return NO_BROWSER;
    if (owners.has(thread)) return undefined;
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    owners.set(thread, { ended, end, onHeld });
    const taken = await send(host, "owner", { on: true }, callMs);
    if (taken.ok) return undefined;
    endTurn(thread);
    return taken.error;
  }

  // The agent's next call carries the note, and goes on from the page as the
  // owner left it. It never learns what the owner typed.
  async function handBack(thread: string): Promise<string | undefined> {
    if (!owners.has(thread)) return NOT_TAKEN;
    const host = hosts.get(thread);
    const answer = host ? await send(host, "owner", { on: false }, callMs) : undefined;
    const where = answer?.ok ? tabUrl.safeParse(answer.result) : undefined;
    const note = handBackNote(where?.success ? where.data.tab?.url : undefined);
    const earlier = notes.get(thread);
    notes.set(thread, earlier ? `${earlier} ${note}` : note);
    endTurn(thread);
    return undefined;
  }

  // Refused here, before the host, unless the owner has the browser.
  function input(thread: string, owned: OwnerInput): Promise<CallResult> {
    const host = hosts.get(thread);
    if (!owners.has(thread) || !host) return Promise.resolve({ ok: false, error: NOT_TAKEN });
    host.lastUsed = performance.now();
    const navigates = owned.kind === "open" || owned.kind === "go";
    return send(host, "input", owned, navigates ? navigateMs : callMs);
  }

  // The idle time counts again from the release, as from the end of a watch.
  function hold(thread: string): () => void {
    holds.set(thread, (holds.get(thread) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = holds.get(thread)! - 1;
      if (left > 0) holds.set(thread, left);
      else holds.delete(thread);
      const host = hosts.get(thread);
      if (host) armIdle(host);
    };
  }

  const hasNetwork = (thread: string) => hosts.get(thread)?.network === true;
  const ownerHas = (thread: string) => owners.has(thread);
  return { call, close, closeAll, hostPid: (thread) => hosts.get(thread)?.child.pid, hasNetwork, watch, takeOver, handBack, input, ownerHas, waitForOwner, hold };
}
