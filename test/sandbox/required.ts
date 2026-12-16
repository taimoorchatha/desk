// Sandbox tests skip on machines without a sandbox. CI sets
// DESK_REQUIRE_SANDBOX=1 so a missing sandbox fails the file instead of
// passing it with every test skipped.
export function skipWithoutSandbox(available: boolean): boolean {
  if (available) return false;
  if (process.env.DESK_REQUIRE_SANDBOX === "1") throw new Error("sandbox required but unavailable");
  return true;
}
