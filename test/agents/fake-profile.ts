// A profile that runs test/agents/fake-agent.ts inside desk's sandbox, for
// tests that go through sessions.ts. Its script and log live in the chat's
// temp folder, which the sandbox lets it reach from any workspace.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentProfile } from "../../src/agents/profile.ts";
import { threadTempDir } from "../../src/sandbox/index.ts";

export const fakeFound = { program: process.execPath, folders: [dirname(process.execPath)] };

export function fakeAgent(thread: string, script: object) {
  const temp = threadTempDir(thread);
  const scriptPath = join(temp, "script.json");
  const logPath = join(temp, "log.jsonl");
  writeFileSync(scriptPath, JSON.stringify(script));
  const profile: AgentProfile = {
    id: "fake",
    name: "Fake agent",
    program: ["bun"],
    argv: (found) => [found.program, join(import.meta.dir, "fake-agent.ts")],
    env: () => ({ FAKE_ACP_SCRIPT: scriptPath, FAKE_ACP_LOG: logPath }),
    readable: [],
    writable: [],
    commandOf: (input) => (input as { command?: string } | undefined)?.command,
    version: (found) => [found.program, "--version"],
    status: (found) => [found.program, "status"],
    signIn: "Run `fake login` in a terminal.",
  };
  const received = (): { method: string; params: any }[] => {
    if (!existsSync(logPath)) return [];
    return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };
  const methods = () => received().map((message) => message.method);
  return { profile, temp, received, methods };
}
