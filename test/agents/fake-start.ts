// Starts the fake agent as a real child process and connects an ACP client to it.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpClient, type AcpClientOptions } from "../../src/agents/acp/client.ts";

export function startFake(script: object | string, options: Partial<AcpClientOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-acp-"));
  const scriptPath = typeof script === "string" ? script : join(dir, "script.json");
  if (typeof script !== "string") writeFileSync(scriptPath, JSON.stringify(script));
  const logPath = join(dir, "log.jsonl");
  const child = Bun.spawn(["bun", join(import.meta.dir, "fake-agent.ts")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, FAKE_ACP_SCRIPT: scriptPath, FAKE_ACP_LOG: logPath },
  });
  const client = createAcpClient({ input: child.stdout, output: child.stdin, ...options });
  const received = () => readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { client, child, received, stderr: () => new Response(child.stderr).text() };
}
