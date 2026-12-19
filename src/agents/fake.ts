// The "Fake agent", so the golden paths can run an agent chat in a real
// browser with no real agent or account (docs/spec/acp.md, decision 11): the
// checkout's test/agents/fake-agent.ts, playing the script DESK_AGENT_FAKE
// names. Only `bun run dev` sets DESK_DEV, and an installed desk has no
// test folder, so only a dev desk from the checkout offers it. It runs
// inside the sandbox like any agent.
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type AgentProfile, commandFromInput, type Found } from "./profile.ts";
import type { AgentBackend } from "./turn.ts";

const checkout = join(import.meta.dir, "..", "..");
const fakeAgentFile = join(checkout, "test", "agents", "fake-agent.ts");

export function devFakeAgent(env: Record<string, string | undefined>): AgentBackend | undefined {
  const script = env.DESK_DEV === "1" ? env.DESK_AGENT_FAKE : undefined;
  if (!script) return undefined;
  const scriptPath = resolve(script);
  const isRunnable = existsSync(fakeAgentFile) && existsSync(scriptPath) && statSync(scriptPath).isFile();
  if (!isRunnable) return undefined;
  // What the fake reads: Bun, itself, the ACP client it imports, and its script.
  const folders = [dirname(process.execPath), dirname(fakeAgentFile), join(checkout, "src", "agents", "acp"), dirname(scriptPath)];
  const found: Found = { program: process.execPath, folders };
  const profile: AgentProfile = {
    id: "fake",
    name: "Fake agent",
    program: ["bun"],
    // Each chat's log goes in its own temp folder, the one the sandbox lets
    // it write, which only the shell knows: $TMPDIR is that folder.
    argv: () => ["/bin/sh", "-c", 'FAKE_ACP_LOG="$TMPDIR/fake-agent-log.jsonl" exec "$0" "$1"', process.execPath, fakeAgentFile],
    env: () => ({ FAKE_ACP_SCRIPT: scriptPath }),
    readable: [],
    writable: [],
    commandOf: commandFromInput,
    version: () => [process.execPath, "--version"],
    status: () => [process.execPath, "--version"],
    signIn: "Run `fake login` in a terminal.",
  };
  return { profile, state: () => ({ on: true, found }) };
}
