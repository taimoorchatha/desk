// `desk` with no command: opens the store, picks the model, serves the app on
// 127.0.0.1 and prints the one-time setup link that signs the browser in.
// main.ts loads this only after the flags are in the environment.
import type { Server } from "bun";
import type { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import packageJson from "../package.json";
import { createBus } from "./bus.ts";
import { changedSince, restore, snapshot } from "./checkpoints/git.ts";
import { openInBrowser } from "./cli/open.ts";
import { config } from "./config.ts";
import { checkPeer, selfTestPeerCheck } from "./http/client-process.ts";
import { createGuard, guardMigrations } from "./http/guard.ts";
import { linkSocketPath, serveLinkSocket } from "./http/link.ts";
import { createLive } from "./http/live.ts";
import { createMachineRoutes, machinesHandler } from "./http/machines.ts";
import { createRoutes, withSecurityHeaders } from "./http/routes.ts";
import { createSessionRoutes } from "./http/sessions.ts";
import { createSignIn, createSignInRoutes, onlyFromLoopback } from "./http/signin.ts";
import { createSockets } from "./http/sockets.ts";
import { createTerminalRoutes } from "./http/terminals.ts";
import { canShowWindow, showSignInWindow } from "./http/signin-dialog.ts";
import { createCredentialRoutes } from "./http/credentials.ts";
import { createPeerRoutes } from "./http/peers.ts";
import { createConnection } from "./llm/connection.ts";
import { createReplies } from "./loop/reply.ts";
import { createMachines, thisRelease } from "./machines/index.ts";
import { startPool } from "./pool/index.ts";
import { startMetrics } from "./pool/loop-monitor.ts";
import { createTyping } from "./peers/typing.ts";
import { loadPeerMode, loadYoloSetting } from "./permissions/rules.ts";
import { ownerRulesWithSwitches } from "./permissions/skills-switch.ts";
import { checkBwrapAtStart } from "./sandbox/bwrap-version.ts";
import { sandboxStatus, workspaceProblem } from "./sandbox/index.ts";
import { createClock } from "./node/clock.ts";
import { nodeId } from "./node/identity.ts";
import { adoptMachineKey } from "./node/key.ts";
import { migrate, openDb } from "./store/db.ts";
import { coreMigrations, newestAt } from "./store/events.ts";
import index from "./web/index.html";

// Bundled into the binary at build time, so an installed copy knows its version.
const version = packageJson.version;

// A second desk on the same data would cut the first one's running replies as
// it resumed them, and take its link socket. Only a running desk answers there;
// a socket file left by a crash refuses the connection.
const linkPath = linkSocketPath(config.home);
const runningDesk = await fetch("http://desk/", { unix: linkPath, signal: AbortSignal.timeout(2000) }).catch(() => null);
if (runningDesk) {
  console.error(`desk: desk is already running with its data in ${config.home}; run \`desk link\` to sign in to it`);
  process.exit(1);
}

// The home holds the session table and the setup code, so only the owner may
// read it. A home desk can't open is the owner's to fix, so it is reported in
// one plain line, not a stack trace.
try {
  mkdirSync(config.home, { recursive: true, mode: 0o700 });
  // mkdirSync's mode only applies when it creates the folder.
  const othersHaveAccess = (statSync(config.home).mode & 0o077) !== 0;
  if (othersHaveAccess) {
    chmodSync(config.home, 0o700);
    console.log(`desk: made ${config.home} private to you`);
  }
} catch (err) {
  console.error(`desk: can't open its data in ${config.home}: ${(err as Error).message}`);
  process.exit(1);
}

// Settled once the start-up test of the sign-in peer check has run, and
// asked through the link socket, which opens before then.
let peerCheckSettled: (on: boolean) => void;
const peerCheckKnown = new Promise<boolean>((resolve) => (peerCheckSettled = resolve));

// Claimed straight after the probe, so a second desk started while this one
// migrates or waits on its model check finds it. The handler can't run before
// the guard below exists: nothing yields until the model check.
try {
  const revokeAll = () => ({ signedOut: guard.revoke("all"), port: config.port });
  serveLinkSocket(linkPath, () => newSetupUrl(guard.newSetupCode()), (req, path) => machinesDoor(req, path), revokeAll, () => peerCheckKnown);
} catch (err) {
  console.warn(`desk: \`desk link\` won't work: ${(err as Error).message}`);
}

let db: Database;
try {
  db = openDb(join(config.home, "desk.db"));
  migrate(db, [...coreMigrations, ...guardMigrations], join(config.home, "desk.db.backup"));
} catch (err) {
  console.error(`desk: can't open its data in ${config.home}: ${(err as Error).message}`);
  process.exit(1);
}

// A workspace desk can't use would fail every new thread, so it is refused
// here, in one plain line, instead.
const workspace = config.defaults.workspace;
try {
  mkdirSync(workspace, { recursive: true });
} catch (err) {
  console.error(`desk: can't make the workspace ${workspace}: ${(err as Error).message}`);
  process.exit(1);
}
const workspaceRefused = workspaceProblem(workspace);
if (workspaceRefused) {
  console.error(`desk: ${workspaceRefused}; pick another with --workspace`);
  process.exit(1);
}

// An old bubblewrap fails every command, and desk would still start and
// serve with no word of why (issue #99). Checked once here, never per command.
const bwrapTooOld = checkBwrapAtStart();
if (bwrapTooOld) console.warn(`desk: commands can't run: ${bwrapTooOld.detail}. To fix: ${bwrapTooOld.fix}`);

const machine = await adoptMachineKey(db, config.home);
const node = nodeId(db);
if (machine.newIdentity) console.log(`desk: this database was copied from another machine; this desk now writes as ${node}`);
const clock = createClock(Date.now, newestAt(db) ?? undefined);
const bus = createBus();

// metrics.db holds only numbers about how desk is doing, so a desk that can't
// open it still starts, and its pool.state frames go out without the history.
let metrics: ReturnType<typeof startMetrics> | undefined;
try {
  metrics = startMetrics(config.home);
} catch (err) {
  console.warn(`desk: metrics are off, metrics.db could not be opened: ${(err as Error).message}`);
}
const pool = startPool({ home: config.home, bus, metrics: metrics?.metrics });
process.on("exit", () => {
  pool.stop();
  metrics?.stop();
});

// The reply loop holds the connection's model object, which the model check
// below points at the right model, so all of this is built before the check.
const connection = createConnection({ home: config.home, env: process.env, forceFake: config.forceFakeLlm });
const llm = connection.llm;
const permissionsFile = join(config.home, "permissions.json");
// The owner's file, behind the "Skills run without asking" switch's ask row
// while it is off (#120), so the owner's own rules still decide the skill tool.
const ownerRules = () => ownerRulesWithSwitches(permissionsFile);
const peerMode = (workspace: string) => loadPeerMode(permissionsFile, workspace);
// The owner's live yolo section, for asks, YOLO's route and its open-chats
// tracker, read where it is used as ownerRules is (yolo.md, GR-Y3).
const yoloSetting = () => loadYoloSetting(permissionsFile);
// When the owner stops typing in a chat, it may take in another chat's message.
const typing = createTyping((thread) => replies.wake(thread));
const replyDeps = { db, node, clock, llm, bus, maxTokens: config.maxTokens, ownerRules, peerMode, yoloSetting, checkpoint: snapshot, changedSince, typing: typing.isTyping, agentOptionsFile: join(config.home, "agent-options.json") };
const replies = createReplies(replyDeps);
const setupPath = join(config.home, "setup-code");
const guard = createGuard({ port: config.port, db, setupCodeFile: setupPath });
const checkpoints = { snapshot, changedSince, restore };
const deps = { db, node, clock, bus, replies, checkpoints, guard, models: () => llm.listModels(), defaults: config.defaults, yoloSetting, metrics: metrics?.metrics };
const live = createLive({ ...deps, typing, poolFrame: pool.frame });
// The terminal (docs/spec/terminal.md, TMF, owner-approved 2026-12-18): its
// routes and socket pass the same guard as the rest, then its switch in
// permissions.json, off by default. Bun has one WebSocket handler per server,
// so sockets.ts hands each socket to the live or the terminal handler by kind.
const terminals = createTerminalRoutes({ guard, defaults: config.defaults, permissionsFile });
const websocket = createSockets({ live: live.websocket, terminal: terminals.websocket });
// Desks on the owner's other machines, reached through SSH tunnels (cloud.md,
// Increment 2, approved by the owner). Only the owner's answers run a step.
const machines = createMachines({ db, node, clock, home: config.home, laptopPort: config.port, version, release: thisRelease() });
const machinesDoor = machinesHandler(machines);

function getStatus(req: Request, server: Server<unknown>): Response {
  // peerTest is set before routes that call this exist. "off" means a sign-in link
  // signs in without the check of which program opened it (A1-13).
  const peerCheck = peerTest.ok ? "on" : "off";
  const status = { ...connection.status(), version, defaultWorkspace: config.defaults.workspace, sandbox: sandboxStatus(), peerCheck };
  return withSecurityHeaders(guard.check(req, server) ?? Response.json(status));
}

// In dev mode Bun's hot reload picks up edits under src/web/ (the page's CSP
// turns a script edit's swap into a page reload; CSS still swaps).
// Its dev server answers its own /_bun/ paths (the page's code and the reload
// socket) before desk's guard sees them, but refuses a foreign Host or Origin
// itself. They carry only the page's code, never data.
const development = config.dev ? { hmr: true } : false;

// The port is taken before the model check, which can wait seconds on the
// network. Until desk is ready every request but the page is told to wait, so
// none reaches the fake model or a reply a crash left half-finished. The "/"
// bundle is static and holds no data, so it is served without the guard;
// everything it fetches goes through it. It is here from the start because
// Bun sets up the dev server only for the routes of the first Bun.serve.
// /setup has a route this early so a sign-in link, which comes with no
// session, is told to wait too. Any other request with no session gets 401,
// now as later: `desk doctor` knows a desk by that answer.
const starting = () => new Response("desk is starting; try again in a moment", { status: 503 });
let server: Server<unknown>;
try {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: config.port,
    // With development: false Bun shares a port another process already
    // serves, so a second desk would quietly answer half of the first's requests.
    reusePort: false,
    routes: { "/": index, "/setup": { GET: (req) => withSecurityHeaders(guard.checkSignedOut(req) ?? starting()) } },
    websocket,
    development,
    fetch: (req, server) => withSecurityHeaders(guard.check(req, server) ?? starting()),
  });
} catch {
  console.error(`desk: port ${config.port} is in use; pick another with --port`);
  process.exit(1);
}

// dev.ts asks for a restart with SIGUSR2 after a code change. Outside dev mode
// the signal is ignored, since its default action would kill desk mid-reply.
// Listened for before the first wait after the port opens: dev.ts may send it
// as soon as the port answers, and until then nothing sends it.
process.on("SIGUSR2", async () => {
  if (!config.dev) return;
  bus.publish({ type: "dev.restarting" });
  await replies.drain();
  // The next desk opens the same tunnels, so their ports must be free by then.
  await machines.stop();
  process.exit(0);
});

// The sign-in peer check tests itself on one connection desk opens to its own
// port, which is why it waits until the port is taken. It runs beside the
// model check, so it adds nothing to a start that waits on the network.
const [reason, peerTest] = await Promise.all([connection.connect(), selfTestPeerCheck(config.port)]);
peerCheckSettled!(peerTest.ok);
console.log(`desk: using the ${connection.status().llm} model (${reason})`);
// A check that can't see connections here would refuse every browser. So the
// owner is never locked out, a link then signs in without it, as it always
// did, and the page's button opens no window: screen 5 says to use a link.
if (!peerTest.ok) console.warn(`desk: ${peerTest.why} So desk shows no sign-in window here, doesn't check which program opens a sign-in link, and doesn't open its link in a browser itself. \`desk link\` works as before.`);
const checkAsker = onlyFromLoopback(server, (req) => checkPeer(req, server));

function windowProblem() {
  if (!peerTest.ok) return "no-peer-check";
  return canShowWindow() ? null : "no-screen";
}

// Signing in from the page's button (docs/spec/signin.md): a window on desk's
// own screen, where the owner types the code the page shows.
const signIn = createSignIn({
  machine: hostname(),
  user: userInfo().username,
  now: Date.now,
  after: (ms, run) => void setTimeout(run, ms),
  randomBytes: (count) => crypto.getRandomValues(new Uint8Array(count)),
  windowProblem,
  checkPeer: checkAsker,
  showWindow: (asker) => showSignInWindow({ port: config.port, asker }),
  newSession: (asker) => guard.newWindowSession(asker),
});

// After the port is taken, so a desk whose port is in use exits before it
// touches a reply. In the same turn as opening the app, so no request is
// handled before the replies a crash left half-finished are repaired.
replies.resume();
server.reload({
  routes: {
    ...createRoutes({ ...deps, checkPeer: peerTest.ok ? checkAsker : "self-test-not-passed" }),
    ...createCredentialRoutes({ guard, connection }),
    ...createSessionRoutes(guard),
    ...createSignInRoutes(guard, signIn),
    ...createPeerRoutes({ ...deps, permissionsFile }),
    ...createMachineRoutes({ guard, machines }),
    ...terminals.routes,
    "/api/live": live.upgrade,
    "/api/status": { GET: getStatus },
    "/": index,
  },
  websocket,
  development,
  fetch: (req, server) => withSecurityHeaders(guard.check(req, server) ?? new Response("Not found", { status: 404 })),
});

// Once this desk holds its own port, so a tunnel can't take it first. When
// desk exits, however it exits, each tunnel's pipe closes and its ssh ends.
machines.startTunnels();

// The file always holds the newest code, until it is used.
function newSetupUrl(code: string): string {
  writeFileSync(setupPath, code, { mode: 0o600 });
  // writeFileSync's mode only applies when it creates the file.
  chmodSync(setupPath, 0o600);
  return `http://127.0.0.1:${config.port}/setup?code=${code}`;
}

// Only once serving works, so a desk that exits above leaves no code behind.
const setupUrl = newSetupUrl(guard.setupCode);
// A service's output is kept in journald or launchd's log, so in service mode
// it never holds a live code (the owner's call in cloud.md, reversible here).
if (config.service) console.log("desk: running as a service; run `desk link` for a sign-in link");
else console.log(`desk: open ${setupUrl} (it works once, within 10 minutes)`);
// With the peer check off, any program could be the one that opens a link, so the owner does.
if (config.openBrowser && peerTest.ok) void openInBrowser(setupUrl);
