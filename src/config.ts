// Everything desk reads from the environment, in one place.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Effort } from "./types.ts";

const env = process.env;

const port = Number(env.DESK_PORT ?? 4141);
const isPort = Number.isInteger(port) && port > 0 && port < 65536;
if (!isPort) throw new Error(`DESK_PORT must be a port number, got "${env.DESK_PORT}"`);

const defaultEffort: Effort = "medium";

export const config = {
  home: resolve(env.DESK_HOME ?? join(homedir(), ".desk")),
  port,
  forceFakeLlm: env.DESK_LLM === "fake",
  openBrowser: process.platform === "darwin" && env.DESK_NO_OPEN !== "1",
  defaults: {
    title: "New thread",
    model: "claude-opus-5-5",
    effort: defaultEffort,
    system: "You are a helpful assistant running inside desk, the owner's self-hosted workspace. Answer plainly and concisely, and use Markdown when it helps.",
  },
};
