// One agent program running as a child process (docs/spec/acp.md, decision 1):
// started through desk's sandbox with its profile's policy, stdin piped for
// ACP, and the last 4 KB of its stderr kept so a crash can say why.
import type { Readable, Writable } from "node:stream";
import { sandboxedSpawn, startedUnsandboxed, threadTempDir } from "../sandbox/index.ts";
import { createAcpClient, type AcpClient, type AcpClientOptions } from "./acp/client.ts";
import { agentEnv, agentPolicy, type AgentProfile, type Found } from "./profile.ts";

const STDERR_KEPT = 4096;
const LAST_LINE_CHARS = 500;
const PIPE_WAIT_MS = 200;
const STDIN_QUEUE_MAX = 8_000_000;

export type AgentProcess = {
  client: AcpClient;
  // Resolves once the program has gone, with why in the owner's words:
  // "Kiro exited (code 1): <the last line of its stderr>".
  exited: Promise<string>;
  stderrTail(): string;
  stop(): void;
  unsandboxed: boolean; // started with the sandbox off, so it can be restarted once it is back on
};

export type AgentChat = { thread: string; workspace: string };

export function startAgentProcess(
  profile: AgentProfile,
  found: Found,
  chat: AgentChat,
  handlers: Pick<AcpClientOptions, "requests" | "onNotification">,
): AgentProcess {
  const threadTmp = threadTempDir(chat.thread);
  const policy = agentPolicy(profile, found, chat.workspace, threadTmp);
  const stopper = new AbortController();
  const stop = () => stopper.abort();
  const env = agentEnv(profile, found, threadTmp);
  const child = sandboxedSpawn(profile.argv(found), policy, { cwd: chat.workspace, env, signal: stopper.signal, stdin: "pipe" });
  const unsandboxed = startedUnsandboxed(child.pid);

  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (text: string) => {
    stderr = (stderr + text).slice(-STDERR_KEPT);
  });
  // Writing to a program that has exited fails with EPIPE; `exited` reports the exit.
  child.stdin!.on("error", () => {});

  // A child the agent detached can hold its pipes open after it exits, so the
  // exit ends it: the pipes get a moment to drain, then desk closes its ends,
  // which ends the client's stream and fails what was open.
  const exited = new Promise<string>((resolve) => {
    child.once("error", (err) => resolve(`${profile.name} couldn't start: ${err.message}`));
    child.once("exit", async (code, signal) => {
      await Promise.race([new Promise((closed) => child.once("close", closed)), Bun.sleep(PIPE_WAIT_MS)]);
      child.stdout!.destroy();
      child.stderr!.destroy();
      resolve(exitWords(profile.name, code, signal, stderr));
    });
  });
  const client = createAcpClient({ input: oneChunkPerTurn(child.stdout!), output: boundedInput(child.stdin!, stop), ...handlers });
  return { client, exited, stderrTail: () => stderr, stop, unsandboxed };
}

// Bun reads a pipe for as long as it holds data, so an agent writing faster
// than desk parses would keep desk's server, timers and Stop from ever running.
export function oneChunkPerTurn(stdout: Readable): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      stdout.on("data", (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk));
        stdout.pause();
        setImmediate(() => stdout.resume());
      });
      stdout.once("close", () => controller.close());
    },
  });
}

// An agent that stops reading while desk keeps answering it would make desk
// queue answers without end. Bun keeps them out of writableLength, so desk counts.
export function boundedInput(stdin: Writable, stop: () => void): { write(text: string): void } {
  let queued = 0;
  stdin.on("drain", () => (queued = 0));
  return {
    write(text) {
      if (stdin.write(text)) return;
      queued += text.length;
      if (queued > STDIN_QUEUE_MAX) stop();
    },
  };
}

function exitWords(name: string, code: number | null, signal: NodeJS.Signals | null, stderr: string): string {
  const how = code === null ? `signal ${signal}` : `code ${code}`;
  const lastLine = stderr.trim().split("\n").at(-1)?.slice(0, LAST_LINE_CHARS);
  return lastLine ? `${name} exited (${how}): ${lastLine}` : `${name} exited (${how})`;
}
