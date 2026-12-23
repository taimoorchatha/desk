// Linux: whether the bubblewrap desk found is new enough for bwrapArgs. An
// older one refuses every command with its own words ("bwrap: Unknown option
// --ro-bind-try"), which a chat read as "command not found" (issue #99).
// Checked once at start, so no chat command waits on `bwrap --version`.
import { execFileSync } from "node:child_process";
import { config } from "../config.ts";
import { BWRAP } from "./bwrap.ts";
import { sandboxAvailable, unsandboxedBy } from "./index.ts";
import { smallEnv } from "./small-env.ts";

// --ro-bind-try is the newest option bwrapArgs uses. The release notes of
// 0.3.1 (github.com/containers/bubblewrap/releases, tag v0.3.1): "New feature
// in this release is --bind-try (as well as --dev-bind-try and
// --ro-bind-try)". The rest are older: --new-session and --unshare-ipc are in
// 0.1.7's notes, --die-with-parent and --remount-ro in 0.1.8's, and --chdir,
// --tmpfs, --proc, --dev, --bind and --ro-bind before those.
export const MIN_BWRAP = "0.3.1";

export type BwrapTooOld = { detail: string; fix: string };

// "bubblewrap 0.3.0" as [0, 3, 0]; undefined when bwrap printed no version.
function parseVersion(text: string): number[] | undefined {
  const match = text.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return undefined;
  return match.slice(1).map(Number);
}

function isOlder(found: number[], needed: number[]): boolean {
  for (let i = 0; i < needed.length; i++) {
    if (found[i] !== needed[i]) return found[i]! < needed[i]!;
  }
  return false;
}

// Undefined when bwrap is new enough, or when its version can't be read: the
// sandbox's own test command (desk doctor) then shows what bwrap says.
export function bwrapTooOld(path = BWRAP): BwrapTooOld | undefined {
  let output: string;
  try {
    output = execFileSync(path, ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], env: smallEnv() });
  } catch {
    return undefined;
  }
  const found = parseVersion(output);
  if (!found) return undefined;
  if (!isOlder(found, parseVersion(MIN_BWRAP)!)) return undefined;
  return {
    detail: `the bubblewrap at ${path} is version ${found.join(".")}, and desk needs ${MIN_BWRAP} or newer to start commands in it`,
    fix:
      `install bubblewrap ${MIN_BWRAP} or newer from your distro, or build a newer release from ` +
      "https://github.com/containers/bubblewrap/releases and copy its bwrap to /usr/local/bin, which desk " +
      "looks in before /usr/bin; then restart desk.",
  };
}

let tooOldAtStart: BwrapTooOld | undefined;

// serve.ts calls this once at start. Tests pass a fake bwrap and inUse.
// It checks even while the switch in Settings has the sandbox off, so turning
// the switch back on still refuses commands an old bwrap can't start.
export function checkBwrapAtStart(path = BWRAP, inUse = !config.unsandboxed && sandboxAvailable() === "bwrap"): BwrapTooOld | undefined {
  tooOldAtStart = inUse ? bwrapTooOld(path) : undefined;
  return bwrapTooOldAtStart();
}

// What the start-up check found; reading it starts no process. Nothing while
// the sandbox is off: commands then start without bwrap, so its age stops none.
export function bwrapTooOldAtStart(): BwrapTooOld | undefined {
  if (unsandboxedBy()) return undefined;
  return tooOldAtStart;
}
