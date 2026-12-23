import { join } from "node:path";
import { config } from "../../src/config.ts";
import { unsandboxedBy } from "../../src/sandbox/index.ts";

// Sandbox tests skip on machines without a sandbox. CI sets
// DESK_REQUIRE_SANDBOX=1 so a missing sandbox fails the file instead of
// passing it with every test skipped.
// With the sandbox turned off they fail instead: their "sandboxed" commands
// would run unconfined on this machine. A test run with no DESK_HOME reads
// the switch from the owner's own ~/.desk, where it may well be off.
export function skipWithoutSandbox(available: boolean): boolean {
  const offBy = unsandboxedBy();
  if (offBy === "shell") throw new Error("DESK_UNSANDBOXED=1 is set, so sandbox tests would run unconfined");
  if (offBy === "settings") {
    const file = join(config.home, "permissions.json");
    throw new Error(`the sandbox is off in ${file}, so sandbox tests would run unconfined; set DESK_HOME to an empty folder`);
  }
  if (available) return false;
  if (process.env.DESK_REQUIRE_SANDBOX === "1") throw new Error("sandbox required but unavailable");
  return true;
}

// Whether a process with exactly this command line runs, such as
// `sleep 30.4242` with the test's pid in it. Inside bwrap's pid namespace $!
// is the namespace's pid, not the host's, so tests can't check that one.
export function isRunning(commandLine: string): boolean {
  return Bun.spawnSync(["pgrep", "-f", `^${commandLine}$`]).exitCode === 0;
}
