// `bun run dev`: runs desk and restarts it after a server change under src/.
// Edits under src/web/ never restart it: desk serves the page with Bun's hot
// reload in dev mode. A CSS edit swaps into the open page; the page's policy
// blocks the swap of a script edit, which reloads the page instead. A server change
// restarts once the saves settle, after desk drains its running replies.
import type { Server, Subprocess } from "bun";
import { watch } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { runOpen } from "./cli/open.ts";
import type { ServerFrame } from "./types.ts";

const srcDir = import.meta.dir;
const mainPath = join(srcDir, "main.ts");

// Settings that move desk's data or loosen the sandbox. A model can write a
// .env file into a workspace, so these must come only from the launching shell.
const LAUNCH_ONLY = ["DESK_UNSANDBOXED", "DESK_HIDE", "DESK_READABLE", "DESK_HOME"];

// On macOS a sandboxed command can read the environment a process started
// with, desk's included, through sysctl KERN_PROCARGS2, and no seatbelt rule
// stops it. So desk starts with only these names from the launching shell, and
// anything else it needs, credentials included, comes from ~/.env, which bun
// loads into memory only, where no other process can see it.
const PASSED_ON = ["PATH", "HOME", "USER", "SHELL", "LANG", "TERM", "TMPDIR"];
// Not secrets: the Anthropic SDK reads these to find the owner's
// `ant auth login` profile and where to send requests.
const SDK_PROFILE = ["XDG_CONFIG_HOME", "ANTHROPIC_CONFIG_DIR", "ANTHROPIC_PROFILE", "ANTHROPIC_BASE_URL"];

function isPassedOn(name: string): boolean {
  const isListed = PASSED_ON.includes(name) || SDK_PROFILE.includes(name);
  return isListed || name.startsWith("LC_") || name.startsWith("DESK_");
}

const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|CREDENTIAL|_KEY)$/i;

// desk starts without them, but dev.ts and the shell still carry them, and
// only the owner can unset them. Names only: a value must never be printed.
export function exportedSecretsWarning(launching: Record<string, string | undefined>): string | undefined {
  const names = Object.keys(launching).filter((name) => launching[name] !== undefined && SECRET_NAME.test(name));
  if (names.length === 0) return undefined;
  return (
    `desk dev: sandboxed commands can read ${names.join(", ")} from this shell's environment. ` +
    "Unset these in the shell that starts desk: every program started from that shell exposes them to sandboxed commands. " +
    "For the model key, use ~/.env or the connect screen."
  );
}

// The command and the explicit environment for one desk process. dev.ts itself
// runs with --no-env-file, so `launching` is the shell's own environment. Each
// launch-only setting is set, empty when the shell has none, because
// --env-file never overrides a variable that is already set; and naming an env
// file stops bun from loading the repo's .env files on its own.
export function deskLaunch(launching: Record<string, string | undefined>, entry = mainPath) {
  const home = launching.HOME || homedir();
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(launching)) {
    if (value !== undefined && isPassedOn(name)) env[name] = value;
  }
  for (const name of LAUNCH_ONLY) env[name] = launching[name] ?? "";
  // Outside the repo, so no workspace inside the checkout can contain it.
  env.DESK_HOME = launching.DESK_HOME || join(home, ".desk-dev");
  env.DESK_DEV = "1";
  return { cmd: ["bun", `--env-file=${join(home, ".env")}`, entry], env };
}

const SETTLE_MS = 1000;
const STARTUP_MS = 10_000;
// desk drains for up to 60 s; one that hangs past that is killed.
const DRAIN_LIMIT_MS = 70_000;
// A desk that failed to start may be too stuck to run its SIGTERM handler.
const KILL_LIMIT_MS = 3000;

// Reloads itself every 2 s, so desk's page is back as soon as a save fixes it.
const FAILED_PAGE =
  '<!doctype html><meta charset="utf-8"><title>desk</title>' +
  "<p>desk failed to start after a code change; fix it and save.</p>" +
  "<script>setTimeout(() => location.reload(), 2000)</script>";

// What a fetch from the page gets: the page's own error line shows it, and
// an HTML body there would be unreadable.
const FAILED_API = { error: "desk failed to start after a code change; fix it and save." };

// Answers in desk's place while a broken edit keeps it from starting, so the
// browser says so instead of showing a dead page. It holds no data and no
// session, but it applies the same Host and Origin rules as desk's guard
// (checkSignedOut in src/http/guard.ts), so no page or request that desk
// would refuse gets an answer, or a socket, from here either.
function serveFailure(port: number): Server<undefined> {
  // Never localhost, as in desk's guard: another user can serve that name on [::1].
  const host = `127.0.0.1:${port}`;
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req, server) {
      if (req.headers.get("host") !== host) return new Response("Misdirected request", { status: 421 });
      // WebSockets skip CORS, so an upgrade proves its origin like a POST.
      const isUpgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
      const isSafeMethod = req.method === "GET" || req.method === "HEAD";
      const needsOrigin = isUpgrade || !isSafeMethod;
      if (needsOrigin && req.headers.get("origin") !== `http://${host}`) return new Response("Forbidden origin", { status: 403 });
      const path = new URL(req.url).pathname;
      if (isUpgrade && path === "/api/live" && server.upgrade(req, { data: undefined })) return undefined;
      if (path.startsWith("/api/")) return Response.json(FAILED_API, { status: 503 });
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
// Each try is cut at the deadline, as a desk can take a connection and hang.
async function answers(desk: Subprocess, port: number): Promise<boolean> {
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    if (desk.exitCode !== null || desk.signalCode !== null) return false;
    const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const answered = await fetch(`http://127.0.0.1:${port}/api/status`, { signal }).then(() => true, () => false);
    if (answered) return true;
    await Bun.sleep(100);
  }
  return false;
}

// Sends desk `signal`, and SIGKILL if it is still running after `limitMs`.
async function stopDesk(desk: Subprocess, signal: NodeJS.Signals, limitMs: number) {
  desk.kill(signal);
  const forced = setTimeout(() => desk.kill("SIGKILL"), limitMs);
  await desk.exited;
  clearTimeout(forced);
}

// Edits the page's hot reload handles, so the server never restarts for them.
function isUiChange(filename: string | null): boolean {
  return filename?.split(sep)[0] === "web";
}

// The child desk never opens a tab (package.json sets DESK_NO_OPEN=1 so a
// restart doesn't), so dev.ts opens one signed in, through the one opener that
// keeps the sign-in code out of every program's arguments (audit A1-4). The
// opener loads only here: the model may edit it, and a bad edit must cost this
// one tab, never the launcher and its failure page. With the child's sign-in
// peer check off, any program could be the one that opens the link, so the
// link is printed for the owner instead (A1-13).
export async function openSignedInTab(home: string, env = process.env, open?: typeof runOpen) {
  if (env.DESK_DEV_NO_OPEN === "1") return;
  const opener = open ?? (await import("./cli/open.ts")).runOpen;
  const { linkSocketPath, requestPeerCheck } = await import("./http/link.ts");
  await opener(home, await requestPeerCheck(linkSocketPath(home)));
}

export function runDev(watchDir = srcDir, entry = mainPath, openTab = openSignedInTab) {
  const warning = exportedSecretsWarning(process.env);
  if (warning) console.warn(warning);
  const port = Number(process.env.DESK_PORT ?? 4141); // config.ts's default
  let desk: Subprocess | undefined; // undefined while a broken edit keeps it down
  let failure: Server<undefined> | undefined;
  let settling: Timer | undefined;
  let busy = false;
  let queued = false;
  let stopping = false; // dev.ts asked desk to exit, so its exit is no failure
  let tabOpened = false; // only the first start opens a tab, never a restart

  function reportFailure(message: string) {
    desk = undefined;
    console.error(`desk dev: ${message}; fix it and save`);
    // The port itself may be what stopped desk, if another program holds it.
    try {
      failure = serveFailure(port);
    } catch (err) {
      console.error(`desk dev: can't show the failure in the browser: ${err}`);
    }
  }

  async function launch() {
    failure?.stop(true);
    failure = undefined;
    const { cmd, env } = deskLaunch(process.env, entry);
    // Set at once, so stopping dev.ts during the start-up check still ends it.
    const started = Bun.spawn(cmd, { env, stdio: ["inherit", "inherit", "inherit"] });
    desk = started;
    if (!(await answers(started, port))) {
      await stopDesk(started, "SIGTERM", KILL_LIMIT_MS);
      reportFailure("desk failed to start after a code change");
      return;
    }
    if (!tabOpened) {
      tabOpened = true;
      openTab(env.DESK_HOME!).catch((err) => console.error(`desk dev: can't open a signed-in tab: ${err.message}`));
    }
    // A desk can answer and then crash, which would leave nothing on the port.
    void started.exited.then(() => {
      if (!stopping) reportFailure("desk exited on its own");
    });
  }

  // One restart at a time; changes during one queue exactly one more.
  async function restart() {
    if (busy) {
      queued = true;
      return;
    }
    busy = true;
    // SIGUSR2 asks desk to drain its running replies and exit.
    stopping = true;
    if (desk) await stopDesk(desk, "SIGUSR2", DRAIN_LIMIT_MS);
    stopping = false;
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

// `bun run dev link` asks the dev desk, with its own DESK_HOME, for a sign-in link.
// What follows `link` is passed on: without it `bun run dev link --revoke-all`
// printed a new link and signed nobody out, the opposite of what was asked.
function runLink() {
  const { cmd, env } = deskLaunch(process.env);
  const linkFlags = process.argv.slice(3);
  const link = Bun.spawnSync([...cmd, "link", ...linkFlags], { env, stdio: ["inherit", "inherit", "inherit"] });
  process.exit(link.exitCode);
}

if (import.meta.main) {
  if (process.argv[2] === "link") runLink();
  else runDev();
}
