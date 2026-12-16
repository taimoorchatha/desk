// run_command: a shell command in the workspace, in its own process group so a
// timeout or Stop kills everything it started. There is no sandbox until M3;
// the environment allow-list only stops accidental leaks of secrets.
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { z } from "zod";
import type { ToolDef } from "../types.ts";

const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 600;
const KILL_GRACE_MS = 3000;
const PIPE_WAIT_MS = 1000;
const KEEP_BYTES = 32 * 1024;
// The only variables any spawned tool sees (run_command and search's rg), so
// no credential such as ANTHROPIC_API_KEY reaches a child process.
export const ALLOWED_ENV = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "SHELL", "TMPDIR"];

// Groups whose shell is still running (or being killed). They are not in
// desk's process group, so Ctrl-C in the terminal never reaches them.
const liveGroups = new Set<number>();

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {} // the group is already gone
}

process.on("exit", () => {
  for (const pid of liveGroups) signalGroup(pid, "SIGKILL");
});
// Listening for a signal replaces Bun's default exit, so exit here; the exit
// handler above then kills the groups.
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

// SIGTERM lets commands clean up; SIGKILL follows for anything that ignores it.
function stopGroup(pid: number) {
  signalGroup(pid, "SIGTERM");
  setTimeout(() => {
    signalGroup(pid, "SIGKILL");
    liveGroups.delete(pid);
  }, KILL_GRACE_MS).unref();
}

// Keeps only the first and last KEEP_BYTES of a stream, so a command that
// prints gigabytes costs a fixed amount of memory.
type Capture = { head: Buffer; tail: Buffer; dropped: number };
function capture(stream: Readable): Capture {
  const cap: Capture = { head: Buffer.alloc(0), tail: Buffer.alloc(0), dropped: 0 };
  stream.on("data", (chunk: Buffer) => {
    const room = KEEP_BYTES - cap.head.length;
    if (room > 0) cap.head = Buffer.concat([cap.head, chunk.subarray(0, room)]);
    const tail = Buffer.concat([cap.tail, chunk.subarray(Math.max(room, 0))]);
    const excess = Math.max(tail.length - KEEP_BYTES, 0);
    cap.dropped += excess;
    cap.tail = tail.subarray(excess);
  });
  return cap;
}

function captured(cap: Capture): string {
  if (cap.dropped === 0) return Buffer.concat([cap.head, cap.tail]).toString("utf8");
  return `${cap.head.toString("utf8")}\n[... ${cap.dropped} bytes cut ...]\n${cap.tail.toString("utf8")}`;
}

export function allowedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ALLOWED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

const runInput = z.object({ command: z.string().min(1), timeout_s: z.number().positive().optional() });
type RunInput = z.infer<typeof runInput>;

export const runCommandTool: ToolDef<RunInput> = {
  name: "run_command",
  description:
    "Run a shell command (/bin/sh -c) in the workspace folder, e.g. to build, test or use git; long output " +
    "keeps its start and end. To read, list, search or edit files, use the file tools instead.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to run" },
      timeout_s: { type: "number", description: "Seconds before it is killed; default 120, at most 600" },
    },
    required: ["command"],
  },
  parse(input) {
    const result = runInput.safeParse(input);
    if (!result.success) throw new Error(z.prettifyError(result.error));
    return result.data;
  },
  kind: "execute",
  parallel: false,
  title: (input) => `run ${input.command.split("\n")[0]}`,
  async run(input, ctx) {
    if (ctx.signal.aborted) return { output: "Stopped before it started.", isError: true };
    const timeoutS = Math.min(input.timeout_s ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
    const child = spawn("/bin/sh", ["-c", input.command], {
      cwd: ctx.workspace,
      env: allowedEnv(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", reject);
    });
    const pipesClosed = new Promise((resolve) => child.once("close", resolve));
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    const pid = child.pid;
    if (pid === undefined) {
      await exited; // rejects with the spawn error
      throw new Error("/bin/sh did not start");
    }
    liveGroups.add(pid);

    let stoppedBy: "timeout" | "abort" | undefined;
    const stop = (reason: "timeout" | "abort") => {
      stoppedBy = reason;
      stopGroup(pid);
    };
    const onAbort = () => stop("abort");
    const timer = setTimeout(() => stop("timeout"), timeoutS * 1000);
    ctx.signal.addEventListener("abort", onAbort);
    const { code, signal } = await exited;
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
    if (!stoppedBy) liveGroups.delete(pid);
    // A background process can hold the pipes open after the shell exits.
    await Promise.race([pipesClosed, Bun.sleep(PIPE_WAIT_MS)]);
    child.stdout.destroy();
    child.stderr.destroy();
    let summary = code === null ? `Killed by ${signal}.` : `Exit code ${code}.`;
    if (stoppedBy === "timeout") summary = `Timed out after ${timeoutS} s and was killed.`;
    if (stoppedBy === "abort") summary = "Stopped by the user and killed.";
    const out = captured(stdout);
    const err = captured(stderr);
    const sections = [summary];
    if (out) sections.push(`stdout:\n${out}`);
    if (err) sections.push(`stderr:\n${err}`);
    return {
      output: sections.join("\n\n"),
      isError: stoppedBy !== undefined,
      display: { type: "command", command: input.command, exitCode: code, stdout: out, stderr: err },
    };
  },
};
