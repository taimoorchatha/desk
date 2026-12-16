// `desk` with no command: opens the store, picks the model, serves the app on
// 127.0.0.1 and prints the one-time setup link that signs the browser in.
// main.ts loads this only after the flags are in the environment.
import type { Server } from "bun";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../package.json";
import { createBus } from "./bus.ts";
import { changedSince, restore, snapshot } from "./checkpoints/git.ts";
import { config } from "./config.ts";
import { createGuard, guardMigrations } from "./http/guard.ts";
import { linkSocketPath, serveLinkSocket } from "./http/link.ts";
import { createLive } from "./http/live.ts";
import { createRoutes } from "./http/routes.ts";
import { createCredentialRoutes } from "./http/credentials.ts";
import { createPeerRoutes } from "./http/peers.ts";
import { createConnection } from "./llm/connection.ts";
import { createReplies } from "./loop/reply.ts";
import { createTyping } from "./peers/typing.ts";
import { loadPeerMode, loadRules } from "./permissions/rules.ts";
import { sandboxStatus } from "./sandbox/index.ts";
import { createClock } from "./node/clock.ts";
import { nodeId } from "./node/identity.ts";
import { migrate, openDb } from "./store/db.ts";
import { coreMigrations, newestAt } from "./store/events.ts";
import index from "./web/index.html";

// Bundled into the binary at build time, so an installed copy knows its version.
const version = packageJson.version;

// The home holds the session table and the setup code, so only the owner may read it.
mkdirSync(config.home, { recursive: true, mode: 0o700 });
const db = openDb(join(config.home, "desk.db"));
migrate(db, [...coreMigrations, ...guardMigrations], join(config.home, "desk.db.backup"));

mkdirSync(config.defaults.workspace, { recursive: true });

const node = nodeId(db);
const clock = createClock(Date.now, newestAt(db) ?? undefined);
const bus = createBus();

const connection = createConnection({ home: config.home, env: process.env, forceFake: config.forceFakeLlm });
const reason = await connection.connect();
console.log(`desk: using the ${connection.status().llm} model (${reason})`);
const llm = connection.llm;

const permissionsFile = join(config.home, "permissions.json");
const ownerRules = () => loadRules(permissionsFile);
const peerMode = (workspace: string) => loadPeerMode(permissionsFile, workspace);
// When the owner stops typing in a chat, it may take in another chat's message.
const typing = createTyping((thread) => replies.wake(thread));
const replyDeps = { db, node, clock, llm, bus, maxTokens: config.maxTokens, ownerRules, peerMode, checkpoint: snapshot, changedSince, typing: typing.isTyping };
const replies = createReplies(replyDeps);
// Before serving, so no request sees a reply a crash left half-finished.
replies.resume();
const setupPath = join(config.home, "setup-code");
const guard = createGuard({ port: config.port, db, setupCodeFile: setupPath });
const checkpoints = { snapshot, changedSince, restore };
const deps = { db, node, clock, bus, replies, checkpoints, guard, models: () => llm.listModels(), defaults: config.defaults };
const live = createLive({ ...deps, typing });

function getStatus(req: Request, server: Server<unknown>): Response {
  const status = { ...connection.status(), version, defaultWorkspace: config.defaults.workspace, sandbox: sandboxStatus() };
  return guard.check(req, server) ?? Response.json(status);
}

// The "/" bundle is static and holds no data, so it is served without the
// guard; everything it fetches goes through it.
try {
  Bun.serve({
    hostname: "127.0.0.1",
    port: config.port,
    // With development: false Bun shares a port another process already
    // serves, so a second desk would quietly answer half of the first's requests.
    reusePort: false,
    routes: {
      ...createRoutes(deps),
      ...createCredentialRoutes({ guard, connection }),
      ...createPeerRoutes({ ...deps, permissionsFile }),
      "/api/live": live.upgrade,
      "/api/status": { GET: getStatus },
      "/": index,
    },
    websocket: live.websocket,
    // In dev mode Bun's hot reload swaps edits under src/web/ into the open page.
    // Its dev server answers its own /_bun/ paths (the page's code and the reload
    // socket) before desk's guard sees them, but refuses a foreign Host or Origin
    // itself. They carry only the page's code, never data.
    development: config.dev ? { hmr: true } : false,
    fetch: (req, server) => guard.check(req, server) ?? new Response("Not found", { status: 404 }),
  });
} catch {
  console.error(`desk: port ${config.port} is in use; pick another with --port`);
  process.exit(1);
}

// dev.ts asks for a restart with SIGUSR2 after a code change. Outside dev mode
// the signal is ignored, since its default action would kill desk mid-reply.
process.on("SIGUSR2", async () => {
  if (!config.dev) return;
  bus.publish({ type: "dev.restarting" });
  await replies.drain();
  process.exit(0);
});

// The file always holds the newest code, until it is used.
function newSetupUrl(code: string): string {
  writeFileSync(setupPath, code, { mode: 0o600 });
  // writeFileSync's mode only applies when it creates the file.
  chmodSync(setupPath, 0o600);
  return `http://127.0.0.1:${config.port}/setup?code=${code}`;
}

// Only once serving works: a second desk on the same port exits above, so it
// can't overwrite the running one's code or take its link socket.
const setupUrl = newSetupUrl(guard.setupCode);
try {
  serveLinkSocket(linkSocketPath(config.home), () => newSetupUrl(guard.newSetupCode()));
} catch (err) {
  console.warn(`desk: \`desk link\` won't work: ${(err as Error).message}`);
}

console.log(`desk: open ${setupUrl} (it works once, within 10 minutes)`);
if (config.openBrowser) Bun.spawn(["open", setupUrl]);
