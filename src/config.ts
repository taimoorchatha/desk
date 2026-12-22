// Everything desk reads from the environment, in one place.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandHome } from "./tools/paths.ts";
import type { Effort } from "./types.ts";

const env = process.env;

const port = Number(env.DESK_PORT ?? 4141);
const isPort = Number.isInteger(port) && port > 0 && port < 65536;
if (!isPort) throw new Error(`DESK_PORT must be a port number, got "${env.DESK_PORT}"`);

const maxTokens = Number(env.DESK_MAX_TOKENS ?? 64000);
const isMaxTokens = Number.isInteger(maxTokens) && maxTokens > 0;
if (!isMaxTokens) throw new Error(`DESK_MAX_TOKENS must be a positive whole number, got "${env.DESK_MAX_TOKENS}"`);

const defaultEffort: Effort = "medium";

// A colon-separated list of paths, like PATH. Unset or empty means none.
function pathList(value: string | undefined): string[] {
  const paths = (value ?? "").split(":").filter((path) => path !== "");
  return paths.map((path) => resolve(expandHome(path)));
}

// Read when asked rather than at start-up, so tests can point it at a fake home.
// The real path: a home reached through a link (/home/me -> /local/home/me)
// breaks bwrap, which can't make a mount point under a link whose target it
// hasn't mounted (#100). It is the same folder either way, so the sandbox
// hides and grants the same files. A home that doesn't exist has no real path.
export function userHome(): string {
  const given = env.HOME || homedir();
  try {
    return realpathSync(given);
  } catch {
    return given;
  }
}

// Home by both names: $HOME as given, which may be a link, and its real path.
// The folder checks need the link's own place, or a folder holding the link
// could become a workspace and a command could swap the link.
export function homeNames(): string[] {
  return [...new Set([resolve(env.HOME || homedir()), userHome()])];
}

export const config = {
  // DESK_HOME and the three sandbox settings must come only from the shell
  // that launched desk, never a .env file: dev.ts sets each one (empty when
  // unset), and bun's --env-file never overrides a variable that is set.
  home: resolve(env.DESK_HOME || join(userHome(), ".desk")),
  unsandboxed: env.DESK_UNSANDBOXED === "1",
  hide: pathList(env.DESK_HIDE),
  readable: pathList(env.DESK_READABLE),
  port,
  forceFakeLlm: env.DESK_LLM === "fake",
  openBrowser: process.platform === "darwin" && env.DESK_NO_OPEN !== "1",
  maxTokens,
  // Set by dev.ts (`bun run dev`): SIGUSR2 then drains and exits for a restart.
  dev: env.DESK_DEV === "1",
  // Set by `desk service`'s unit (cloud.md, Increment 2): its log is kept by
  // journald or launchd, so serve.ts never prints a live sign-in link there.
  service: env.DESK_SERVICE === "1",
  defaults: {
    title: "New thread",
    model: "claude-opus-5-5",
    effort: defaultEffort,
    // Created at start-up; a new thread's tools work in this folder unless it names another.
    workspace: resolve(expandHome(env.DESK_WORKSPACE ?? join(userHome(), "desk-workspace"))),
    // The awareness block before it already says where the chat runs (docs/spec/awareness.md).
    system: "Answer plainly and concisely, and use Markdown when it helps.",
  },
};
