// `bun run dev`: runs desk and restarts it after a server change under src/.
// Edits under src/web/ never restart it: desk serves the page with Bun's hot
// reload in dev mode, which swaps them into the open page. A server change
// restarts once the saves settle, after desk drains its running replies.
import type { Server, Subprocess } from "bun";
import { watch } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { ServerFrame } from "./types.ts";

const srcDir = import.meta.dir;
const mainPath = join(srcDir, "main.ts");

// Settings that move desk's data or loosen the sandbox. A model can write a
// .env file into a workspace, so these must come only from the launching shell.
const LAUNCH_ONLY = ["DESK_UNSANDBOXED", "DESK_HIDE", "DESK_READABLE", "DESK_HOME"];

// On macOS a sandboxed command can read the environment a process started
// with, desk's included, through sysctl KERN_PROCARGS2, and no seatbelt rule
// stops it. bun loads ~/.env into memory only, where no other process can see
// it, so credentials come from there and never from the launching shell.
const CREDENTIALS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

// The command and the explicit environment for one desk process. dev.ts itself
// runs with --no-env-file, so `launching` is the shell's own environment. Each
// launch-only setting is set, empty when the shell has none, because
// --env-file never overrides a variable that is already set; and naming an env
// file stops bun from loading the repo's .env files on its own.
export function deskLaunch(launching: Record<string, string | undefined>, entry = mainPath) {
  const home = launching.HOME || homedir();
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(launching)) {
    if (value !== undefined) env[name] = value;
  }
  for (const name of LAUNCH_ONLY) env[name] = launching[name] ?? "";
  for (const name of CREDENTIALS) delete env[name];
  // Outside the repo, so no workspace inside the checkout can contain it.
  env.DESK_HOME = launching.DESK_HOME || join(home, ".desk-dev");
  env.DESK_DEV = "1";
  return { cmd: ["bun", `--env-file=${join(home, ".env")}`, entry], env };
}

const SETTLE_MS = 1000;
const STARTUP_MS = 10_000;
// desk drains for up to 60 s; one that hangs past that is killed.
const DRAIN_LIMIT_MS = 70_000;

// Reloads itself every 2 s, so desk's page is back as soon as a save fixes it.
const FAILED_PAGE =
  '<!doctype html><meta charset="utf-8"><title>desk</title>' +
  "<p>desk failed to start after a code change; fix it and save.</p>" +
  "<script>setTimeout(() => location.reload(), 2000)</script>";

// Answers in desk's place while a broken edit keeps it from starting, so the
// browser says so instead of showing a dead page. It holds no data and no
// session, so it checks only what desk's guard checks first: Host, and Origin
// for its socket, which tells an open page the start failed.
function serveFailure(port: number): Server<undefined> {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req, server) {
      if (!hosts.includes(req.headers.get("host") ?? "")) return new Response("Misdirected request", { status: 421 });
      const fromPage = hosts.some((host) => req.headers.get("origin") === `http://${host}`);
      const isLive = fromPage && new URL(req.url).pathname === "/api/live";
      if (isLive && server.upgrade(req, { data: undefined })) return undefined;
      return new Response(FAILED_PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8" } });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: "dev.failed" } satisfies ServerFrame));
      },
      message() {},
    },
  });
}

// Whether a new desk answers /api/status before it exits or time runs out.
// Any answer counts, a 401 included: the guard answering means desk serves.
async function answers(desk: Subprocess, port: number): Promise<boolean> {
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    if (desk.exitCode !== null || desk.signalCode !== null) return false;
    const answered = await fetch(`http://127.0.0.1:${port}/api/status`).then(() => true, () => false);
    if (answered) return true;
    await Bun.sleep(100);
  }
  return false;
}

// SIGUSR2 asks desk to drain its running replies and exit.
async function stopDesk(desk: Subprocess) {
  desk.kill("SIGUSR2");
  const forced = setTimeout(() => desk.kill("SIGKILL"), DRAIN_LIMIT_MS);
  await desk.exited;
  clearTimeout(forced);
}

// Edits the page's hot reload handles, so the server never restarts for them.
function isUiChange(filename: string | null): boolean {
  return filename?.split(sep)[0] === "web";
}

export function runDev(watchDir = srcDir, entry = mainPath) {
  const exported = CREDENTIALS.filter((name) => process.env[name] !== undefined);
  if (exported.length > 0) {
    console.warn(
      `desk dev: sandboxed commands can read ${exported.join(" and ")} from this process's environment. ` +
        "desk doesn't pass it on: put it in ~/.env and unset it in your shell.",
    );
  }
  const port = Number(process.env.DESK_PORT ?? 4141); // config.ts's default
  let desk: Subprocess | undefined; // undefined while a broken edit keeps it down
  let failure: Server<undefined> | undefined;
  let settling: Timer | undefined;
  let busy = false;
  let queued = false;

  async function launch() {
    failure?.stop(true);
    failure = undefined;
    const { cmd, env } = deskLaunch(process.env, entry);
    // Set at once, so stopping dev.ts during the start-up check still ends it.
    desk = Bun.spawn(cmd, { env, stdio: ["inherit", "inherit", "inherit"] });
    if (await answers(desk, port)) return;
    desk.kill();
    await desk.exited;
    desk = undefined;
    console.error("desk dev: desk failed to start after a code change; fix it and save");
    // The port itself may be what stopped desk, if another program holds it.
    try {
      failure = serveFailure(port);
    } catch (err) {
      console.error(`desk dev: can't show the failure in the browser: ${err}`);
    }
  }

  // One restart at a time; changes during one queue exactly one more.
  async function restart() {
    if (busy) {
      queued = true;
      return;
    }
    busy = true;
    if (desk) await stopDesk(desk);
    await launch();
    busy = false;
    if (!queued) return;
    queued = false;
    await restart();
  }

  // A multi-file save restarts once: wait until no change has come for a second.
  watch(watchDir, { recursive: true }, (_event, filename) => {
    if (isUiChange(filename)) return;
    clearTimeout(settling);
    settling = setTimeout(() => {
      console.log("desk dev: restarting after a code change");
      void restart();
    }, SETTLE_MS);
  });
  void restart();

  function stop() {
    desk?.kill();
    process.exit(0);
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (import.meta.main) runDev();
