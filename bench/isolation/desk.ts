// A desk built in process from a given src folder, wired as serve.ts wires it,
// with a temp DESK_HOME, a scripted model, an event-delay probe and a publish
// time stamped on every frame. Run as a script, it serves on 127.0.0.1 and
// prints {port, headers} as one JSON line, so a bench in another process can
// measure it without sharing its event loop:
//   bun bench/isolation/desk.ts [--src <folder>] [--sync full|normal]
import { dlopen, FFIType, ptr } from "bun:ffi";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Server } from "bun";
import type { Sessions } from "../../src/browser/sessions.ts";
import type { FakeTurn } from "../../src/llm/fake.ts";
import type { LlmRequest } from "../../src/types.ts";
import { startProbe } from "./probe.ts";

export type Script = (req: LlmRequest) => FakeTurn;
export type HeavyKind = "stream" | "cmd" | "walk" | "spawns";
type Size = "full" | "small";

// The full run's heavy work, and the smaller shape HK's test runs in 4 s.
export const SIZES = {
  full: { streamBytes: 2 * 1024 * 1024, streamChunks: 5000, cmdBytes: 50_000_000 },
  small: { streamBytes: 256 * 1024, streamChunks: 1000, cmdBytes: 10_000_000 },
};
const STEPS = { cmd: 3, walk: 3, spawns: 5 };

// A heavy thread's first message names its work; any other thread is light.
export function heavyMessage(kind: HeavyKind, size: Size = "full"): string {
  return `bench heavy ${kind} ${size}`;
}

// Model calls since the last message the owner typed (tool results don't count).
export function stepsThisTurn(req: LlmRequest): number {
  let steps = 0;
  for (const message of [...req.messages].reverse()) {
    const isToolResult = Array.isArray(message.content) && message.content.some((block) => block.type === "tool_result");
    if (message.role === "user" && !isToolResult) break;
    if (message.role === "assistant") steps++;
  }
  return steps;
}

export const benchScript: Script = (req) => {
  const match = /bench heavy (stream|cmd|walk|spawns) (full|small)/.exec(JSON.stringify(req.messages[0]));
  // Light chats get a short answer in 8 chunks 5 ms apart: about 45 ms when desk is idle.
  if (!match) return { text: "Sure, here is a short answer to that question.", chunks: 8, delayMs: 5 };
  const kind = match[1] as HeavyKind;
  const size = SIZES[match[2] as Size];
  if (kind === "stream") {
    const text = "lorem ipsum dolor sit amet ".repeat(size.streamBytes / 27 + 1).slice(0, size.streamBytes);
    return { text, chunks: size.streamChunks };
  }
  if (stepsThisTurn(req) >= STEPS[kind]) return { text: "done" };
  if (kind === "cmd") return { text: "", toolCalls: [{ name: "run_command", input: { command: `yes | head -c ${size.cmdBytes}` } }] };
  if (kind === "spawns") return { text: "", toolCalls: [{ name: "run_command", input: { command: "true" } }] };
  const walk = [{ name: "list_files", input: { pattern: "**/*.txt" } }, { name: "search", input: { pattern: "needle" } }];
  return { text: "", toolCalls: walk };
};

// CPU of desk's reaped children (git, sandbox-exec, sh, rg): getrusage(RUSAGE_CHILDREN).
const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
  getrusage: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
});
function childCpuMs(): number {
  const usage = new BigInt64Array(18);
  libc.symbols.getrusage(-1, ptr(usage));
  // ru_utime, then ru_stime: each 8 bytes of seconds and (at least) 4 of microseconds.
  const ms = (at: number) => Number(usage[at]!) * 1000 + Number(usage[at + 1]! & 0xffffffffn) / 1000;
  return ms(0) + ms(2);
}

const allowAll = () => [{ tool: "*", effect: "allow" as const }];

export function tempFolder(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

// One temp root holds the home, the checkpoint store and the default
// workspace, side by side: a workspace inside DESK_HOME would be hidden.
export type DeskOptions = { src?: string; root?: string; script?: Script; sync?: "full" | "normal"; routes?: Record<string, unknown> };

export async function buildDesk(opts: DeskOptions = {}) {
  const src = opts.src ?? join(import.meta.dir, "../../src");
  const load = (path: string) => import(join(src, path));
  const { createBus } = (await load("bus.ts")) as typeof import("../../src/bus.ts");
  const git = (await load("checkpoints/git.ts")) as typeof import("../../src/checkpoints/git.ts");
  const { createGuard, guardMigrations } = (await load("http/guard.ts")) as typeof import("../../src/http/guard.ts");
  const { createLive } = (await load("http/live.ts")) as typeof import("../../src/http/live.ts");
  const { createRoutes } = (await load("http/routes.ts")) as typeof import("../../src/http/routes.ts");
  const { createFakeLlm } = (await load("llm/fake.ts")) as typeof import("../../src/llm/fake.ts");
  const { createReplies } = (await load("loop/reply.ts")) as typeof import("../../src/loop/reply.ts");
  const { createTyping } = (await load("peers/typing.ts")) as typeof import("../../src/peers/typing.ts");
  const { createClock } = (await load("node/clock.ts")) as typeof import("../../src/node/clock.ts");
  const { nodeId } = (await load("node/identity.ts")) as typeof import("../../src/node/identity.ts");
  const { migrate, openDb } = (await load("store/db.ts")) as typeof import("../../src/store/db.ts");
  const { coreMigrations } = (await load("store/events.ts")) as typeof import("../../src/store/events.ts");

  const root = opts.root ?? tempFolder("desk-bench-");
  const home = join(root, "home");
  const storeRoot = join(root, "checkpoints");
  const workspace = join(root, "workspace");
  for (const folder of [home, storeRoot, workspace]) mkdirSync(folder, { recursive: true });
  const db = openDb(join(home, "desk.db"));
  // Only this bench's database, so the owner can judge HE from numbers, not
  // from a change in src. Unset, it is as openDb leaves it: on macOS the
  // system SQLite already defaults to NORMAL in WAL mode.
  if (opts.sync) db.run(`PRAGMA synchronous = ${opts.sync.toUpperCase()}`);
  migrate(db, [...coreMigrations, ...guardMigrations]);
  const node = nodeId(db);
  const clock = createClock();
  const bus = createBus();
  const publish = bus.publish;
  bus.publish = (frame) => publish(Object.assign({}, frame, { ts: Date.now() }));

  const llm = createFakeLlm(opts.script ?? benchScript);
  const checkpoints = {
    snapshot: (folder: string) => git.snapshot(folder, { storeRoot }),
    changedSince: (folder: string, commit: string) => git.changedSince(folder, commit, { storeRoot }),
    restore: (folder: string, commit: string) => git.restore(folder, commit, { storeRoot }),
  };
  const typing = createTyping((thread) => replies.wake(thread));
  const replyDeps = { db, node, clock, llm, bus, maxTokens: 64000, ownerRules: allowAll, checkpoint: checkpoints.snapshot, changedSince: checkpoints.changedSince, typing: typing.isTyping };
  const replies = createReplies(replyDeps);

  // The guard needs the port before serving, so borrow a free one.
  const borrowed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = borrowed.port!;
  borrowed.stop(true);
  const guard = createGuard({ port, db });
  const defaults = { title: "New thread", model: "fake", effort: "medium" as const, system: "Be brief.", workspace };
  // A fake peer check: the bench signs in with guard.redeem, never through /setup.
  const checkPeer = async () => ({ ok: true as const, asker: "bench" });
  // desk's own browser sessions keep their list of hosts in config.home, which
  // is ~/.desk in process, as only the script sets DESK_HOME: making them would
  // end the owner's browsers, or fail where there is no ~/.desk, as on a fresh
  // CI runner. A src from before the browser (package BR5) has no sessions.ts.
  const sessionsFile = join(src, "browser/sessions.ts");
  let browser: { sessions: () => Sessions } | undefined;
  if (existsSync(sessionsFile)) {
    const { createSessions } = (await import(sessionsFile)) as typeof import("../../src/browser/sessions.ts");
    const sessions = createSessions({ pidFile: join(home, "browser-hosts.json") });
    browser = { sessions: () => sessions };
  }
  const deps = { db, node, clock, bus, replies, checkPeer, checkpoints, guard, models: () => llm.listModels(), defaults, browser };
  const live = createLive({ ...deps, typing });
  const probe = startProbe(2);
  // Counted from the last reset, which the bench makes once its threads are warm.
  let since = { wall: performance.now(), cpu: process.cpuUsage(), children: childCpuMs() };
  function stats(reset: boolean) {
    const cpu = process.cpuUsage(since.cpu);
    const wallMs = performance.now() - since.wall;
    const body = { wallMs, cpuMs: (cpu.user + cpu.system) / 1000, childCpuMs: childCpuMs() - since.children, delay: probe.summary(), rssMb: process.memoryUsage().rss / 1e6 };
    if (!reset) return body;
    probe.reset();
    since = { wall: performance.now(), cpu: process.cpuUsage(), children: childCpuMs() };
    return body;
  }
  const statsRoute = (req: Request, server: Server<unknown>) => guard.check(req, server) ?? Response.json(stats(new URL(req.url).searchParams.has("reset")));

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    reusePort: false,
    // As serve.ts outside dev mode: the page bench gets the bundled page, no hot reload.
    development: false,
    routes: { ...createRoutes(deps), "/api/live": live.upgrade, "/bench/stats": statsRoute, ...opts.routes },
    websocket: live.websocket,
    fetch: (req, server) => guard.check(req, server) ?? new Response("Not found", { status: 404 }),
  });
  const signedIn = guard.redeem(guard.setupCode)!;
  // A --src from before the page's token (package SH) returns the cookie's
  // token alone, and its guard ignores the header.
  const tokens = typeof signedIn === "string" ? { cookie: signedIn, page: "" } : signedIn;
  const host = `127.0.0.1:${port}`;
  const headers = { host, origin: `http://${host}`, cookie: `desk_session_${port}=${tokens.cookie}`, "x-desk-session": tokens.page };

  // The drain lets running replies reach a safe point before the database closes.
  async function stop() {
    await replies.drain(5000);
    probe.stop();
    server.stop(true);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
  return { port, host, headers, db, bus, clock, replies, guard, probe, stop };
}

if (import.meta.main) {
  // Ends this desk when the bench that started it is killed, which skips its cleanup.
  // A test of the bench's own exit handler sets DESK_NO_LEASH, or the leash would hide a broken handler.
  if (!process.env.DESK_NO_LEASH) await import("../../test/leash.ts");
  const { values } = parseArgs({ options: { src: { type: "string" }, sync: { type: "string" } } });
  const isSync = values.sync === undefined || values.sync === "full" || values.sync === "normal";
  if (!isSync) throw new Error(`--sync must be full or normal, got "${values.sync}"`);
  // Set before src's config.ts loads, so the sandbox hides this desk's home, not ~/.desk.
  const root = tempFolder("desk-bench-");
  process.env.DESK_HOME = join(root, "home");
  // The sandbox's own SIGTERM handler exits, and with it this desk.
  process.on("exit", () => rmSync(root, { recursive: true, force: true }));
  const desk = await buildDesk({ src: values.src, root, sync: values.sync as DeskOptions["sync"] });
  console.log(JSON.stringify({ port: desk.port, headers: desk.headers }));
}
