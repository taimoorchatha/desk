// Sandbox tests skip on machines without a sandbox. CI sets
// DESK_REQUIRE_SANDBOX=1 so a missing sandbox fails the file instead of
// passing it with every test skipped.
export function skipWithoutSandbox(available: boolean): boolean {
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
