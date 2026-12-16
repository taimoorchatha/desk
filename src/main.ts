// Entry point: opens the store, picks the model, serves the app on 127.0.0.1
// and prints the one-time setup link that signs the browser in.
import type { Server } from "bun";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBus } from "./bus.ts";
import { changedSince, restore, snapshot } from "./checkpoints/git.ts";
import { config } from "./config.ts";
import { createGuard, guardMigrations } from "./http/guard.ts";
import { createLive } from "./http/live.ts";
import { createRoutes } from "./http/routes.ts";
import { createAnthropicLlm } from "./llm/anthropic.ts";
import { chooseLlm } from "./llm/choose.ts";
import { createReplies } from "./loop/reply.ts";
import { loadRules } from "./permissions/rules.ts";
import { sandboxStatus } from "./sandbox/index.ts";
import { createClock } from "./node/clock.ts";
import { nodeId } from "./node/identity.ts";
import { migrate, openDb } from "./store/db.ts";
import { coreMigrations, newestAt } from "./store/events.ts";
import index from "./web/index.html";

// The home holds the session table and the setup code, so only the owner may read it.
mkdirSync(config.home, { recursive: true, mode: 0o700 });
const db = openDb(join(config.home, "desk.db"));
migrate(db, [...coreMigrations, ...guardMigrations], join(config.home, "desk.db.backup"));

mkdirSync(config.defaults.workspace, { recursive: true });

const node = nodeId(db);
const clock = createClock(Date.now, newestAt(db) ?? undefined);
const bus = createBus();

const { llm, mode, reason } = await chooseLlm(createAnthropicLlm(), config.forceFakeLlm);
console.log(`desk: using the ${mode} model (${reason})`);

const ownerRules = () => loadRules(join(config.home, "permissions.json"));
const replies = createReplies({ db, node, clock, llm, bus, maxTokens: config.maxTokens, ownerRules, checkpoint: snapshot });
// Before serving, so no request sees a reply a crash left half-finished.
replies.resume();
const setupPath = join(config.home, "setup-code");
const guard = createGuard({ port: config.port, db, setupCodeFile: setupPath });
const checkpoints = { snapshot, changedSince, restore };
const deps = { db, node, clock, bus, replies, checkpoints, guard, models: () => llm.listModels(), defaults: config.defaults };
const live = createLive(deps);

function getStatus(req: Request, server: Server<unknown>): Response {
  return guard.check(req, server) ?? Response.json({ llm: mode, defaultWorkspace: config.defaults.workspace, sandbox: sandboxStatus() });
}

// The "/" bundle is static and holds no data, so it is served without the
// guard; everything it fetches goes through it.
Bun.serve({
  hostname: "127.0.0.1",
  port: config.port,
  routes: {
    ...createRoutes(deps),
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

// dev.ts asks for a restart with SIGUSR2 after a code change. Outside dev mode
// the signal is ignored, since its default action would kill desk mid-reply.
process.on("SIGUSR2", async () => {
  if (!config.dev) return;
  bus.publish({ type: "dev.restarting" });
  await replies.drain();
  process.exit(0);
});

// Written only once serving works, so a second desk that fails to bind the
// port can't overwrite the running one's code.
writeFileSync(setupPath, guard.setupCode, { mode: 0o600 });
// writeFileSync's mode only applies when it creates the file.
chmodSync(setupPath, 0o600);

const setupUrl = `http://127.0.0.1:${config.port}/setup?code=${guard.setupCode}`;
console.log(`desk: open ${setupUrl} (it works once, within 10 minutes)`);
if (config.openBrowser) Bun.spawn(["open", setupUrl]);
