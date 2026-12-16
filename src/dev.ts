// `bun run dev`: runs desk and restarts it when anything under src/ changes.
// `bun --watch` only follows the server's own imports, and the page bundle is
// built from index.html at start-up, so it never noticed edits under src/web/.
import type { Subprocess } from "bun";
import { watch } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
  return { cmd: ["bun", `--env-file=${join(home, ".env")}`, entry], env };
}

function startDesk(): Subprocess {
  const { cmd, env } = deskLaunch(process.env);
  return Bun.spawn(cmd, { env, stdio: ["inherit", "inherit", "inherit"] });
}

function runDev() {
  const exported = CREDENTIALS.filter((name) => process.env[name] !== undefined);
  if (exported.length > 0) {
    console.warn(
      `desk dev: sandboxed commands can read ${exported.join(" and ")} from this process's environment. ` +
        "desk doesn't pass it on: put it in ~/.env and unset it in your shell.",
    );
  }
  let desk = startDesk();
  let pending: Timer | undefined;

  async function restart() {
    const old = desk;
    old.kill();
    // Wait for the old process to free the port before the new one binds it.
    await old.exited;
    // Another change may have started a new desk while this one waited.
    if (desk !== old) return;
    console.log("desk dev: restarting after a change");
    desk = startDesk();
  }

  // One editor save can fire several events, so wait for them to settle.
  watch(srcDir, { recursive: true }, () => {
    clearTimeout(pending);
    pending = setTimeout(restart, 100);
  });

  function stop() {
    desk.kill();
    process.exit(0);
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (import.meta.main) runDev();
