// run_command: a shell command in the workspace, confined by the OS sandbox.
// When it ends, by itself, by timeout or by Stop, everything it started is
// killed. The environment allow-list keeps desk's own secrets out of it.
import { readdirSync } from "node:fs";
import type { Readable } from "node:stream";
import { z } from "zod";
import { commandWatch } from "../pool/watch.ts";
import { bwrapTooOldAtStart } from "../sandbox/bwrap-version.ts";
import { defaultPolicy, isSecretEnvName, killTree, sandboxedSpawn, threadTempDir, unsandboxedBy } from "../sandbox/index.ts";
import type { ToolDef } from "../types.ts";
import { linkedPolicy, swappedFolder } from "./paths.ts";

const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 600;
const PIPE_WAIT_MS = 1000;
const KEEP_BYTES = 32 * 1024;
// The only variables of desk's own that any spawned tool sees (run_command and
// search's rg), so no credential such as ANTHROPIC_API_KEY reaches a child process.
export const ALLOWED_ENV = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "SHELL", "TMPDIR"];

// Keeps only the first and last KEEP_BYTES of a stream, so a command that
// prints gigabytes costs a fixed amount of memory. Chunks are kept by
// reference and joined once at the end: copying the tail on every chunk cost
// seconds of main thread for a chatty command, and every chat waited on it.
type Capture = { head: Buffer[]; headBytes: number; tail: Buffer[]; tailBytes: number; dropped: number };
export function capture(stream: Readable): Capture {
  const cap: Capture = { head: [], headBytes: 0, tail: [], tailBytes: 0, dropped: 0 };
  stream.on("data", (chunk: Buffer) => {
    const room = KEEP_BYTES - cap.headBytes;
    if (room > 0) {
      const part = chunk.subarray(0, room);
      cap.head.push(part);
      cap.headBytes += part.length;
    }
    const rest = chunk.subarray(Math.max(room, 0));
    if (rest.length === 0) return;
    cap.tail.push(rest);
    cap.tailBytes += rest.length;
    // A whole chunk leaves the front only while the rest still covers KEEP_BYTES.
    while (cap.tailBytes - cap.tail[0]!.length >= KEEP_BYTES) {
      const first = cap.tail.shift()!;
      cap.tailBytes -= first.length;
      cap.dropped += first.length;
    }
  });
  return cap;
}

export function captured(cap: Capture): string {
  const head = Buffer.concat(cap.head);
  const joined = Buffer.concat(cap.tail);
  const excess = Math.max(joined.length - KEEP_BYTES, 0);
  const tail = joined.subarray(excess);
  const dropped = cap.dropped + excess;
  if (dropped === 0) return Buffer.concat([head, tail]).toString("utf8");
  return `${head.toString("utf8")}\n[... ${dropped} bytes cut ...]\n${tail.toString("utf8")}`;
}

export function allowedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ALLOWED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

// Bun loads .env by itself, and on a hidden one it fails with EPERM or exit 1
// and no output, so `bun test` and `bun run` broke in any project with a .env.
// BUN_OPTIONS is Bun's own variable for arguments to every bun started under
// the command, nested ones too, so the model's command runs as written. It
// loosens nothing: the sandbox still refuses the file's bytes.
const NO_ENV_FILE = "--no-env-file";

// A hidden .env is still a likely cause when a command fails: Bun runs
// without its variables, and other tools that load .env files themselves get
// EPERM or an empty file with no word of why. So a failed command in a
// workspace with one gets this line.
const ENV_HINT =
  "Note: this workspace has a .env file that desk hides from commands. desk runs Bun with " +
  `BUN_OPTIONS=${NO_ENV_FILE}, so Bun skips the file and its variables are not set; a command that sets ` +
  "BUN_OPTIONS itself must keep that flag. Other tools that load .env files themselves can fail on it (EPERM, or " +
  "exit 1 with no output) or run without its variables. If the command needs them, ask the owner to let this " +
  "workspace's .env files be read in Settings.";

function hasHiddenEnv(workspace: string): boolean {
  return readdirSync(workspace, { withFileTypes: true }).some((entry) => !entry.isDirectory() && isSecretEnvName(entry.name));
}

const runInput = z.object({
  command: z.string().min(1),
  timeout_s: z.number().positive().optional(),
  network: z.boolean().optional(),
});
type RunInput = z.infer<typeof runInput>;

export const runCommandTool: ToolDef<RunInput> = {
  name: "run_command",
  description:
    "Run a shell command (/bin/sh -c) in the workspace folder, e.g. to build, test or use git; long output " +
    "keeps its start and end. To read, list, search or edit files, use the file tools instead. It runs in a " +
    "sandbox: it can write only in the workspace and $TMPDIR, can't read most of the home folder, and has " +
    "no network unless network is true.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to run" },
      timeout_s: { type: "number", description: "Seconds before it is killed; default 120, at most 600" },
      network: { type: "boolean", description: "Allow internet access (never localhost); default false" },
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
    // bwrap's own refusal reads like the command's, and the model took it for
    // "command not found" (issue #99), so the sandbox is named instead.
    const tooOld = bwrapTooOldAtStart();
    if (tooOld) return { output: `The sandbox can't start, so the command didn't run: ${tooOld.detail}. The owner can fix it: ${tooOld.fix}`, isError: true };
    const timeoutS = Math.min(input.timeout_s ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
    const swapped = swappedFolder(ctx.workspace);
    if (swapped) return { output: swapped, isError: true };
    const threadTmp = threadTempDir(ctx.thread);
    const policy = defaultPolicy(ctx.workspace, threadTmp, input.network === true, ctx.readEnvFiles);
    // The policy realpaths the workspace again, so a swap since the check
    // above shows up here. Once they match, the sandbox grants only the
    // literal checked path, which a link swapped in later doesn't match.
    const moved = linkedPolicy(ctx.workspace, policy.workspace);
    if (moved) return { output: moved, isError: true };
    const env = allowedEnv();
    env.TMPDIR = threadTmp;
    // DESK_UNSANDBOXED=1 or the owner's switch in Settings, as sandboxedSpawn reads it.
    const isUnsandboxed = unsandboxedBy() !== undefined;
    const envHidden = !ctx.readEnvFiles && !isUnsandboxed;
    if (envHidden) env.BUN_OPTIONS = NO_ENV_FILE;
    const child = sandboxedSpawn(["/bin/sh", "-c", input.command], policy, { cwd: ctx.workspace, env });
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", reject);
    });
    const pipesClosed = new Promise((resolve) => child.once("close", resolve));
    const stdout = capture(child.stdout!);
    const stderr = capture(child.stderr!);
    const pid = child.pid;
    if (pid === undefined) {
      await exited; // rejects with the spawn error
      throw new Error("/bin/sh did not start");
    }

    let stoppedBy: "timeout" | "abort" | "memory" | undefined;
    let memoryMessage = "";
    const stop = (reason: "timeout" | "abort") => {
      stoppedBy = reason;
      killTree(pid);
    };
    // The watch stops a command that is eating the machine's memory, with its own words.
    const endWatch = commandWatch.track({
      pid,
      thread: ctx.thread,
      workspace: ctx.workspace,
      stop(message) {
        memoryMessage = message;
        stoppedBy = "memory";
        killTree(pid);
      },
    });
    const onAbort = () => stop("abort");
    const timer = setTimeout(() => stop("timeout"), timeoutS * 1000);
    ctx.signal.addEventListener("abort", onAbort);
    const { code, signal } = await exited.finally(endWatch);
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
    // A background process can hold the pipes open after the shell exits.
    await Promise.race([pipesClosed, Bun.sleep(PIPE_WAIT_MS)]);
    child.stdout!.destroy();
    child.stderr!.destroy();
    let summary = code === null ? `Killed by ${signal}.` : `Exit code ${code}.`;
    if (stoppedBy === "timeout") summary = `Timed out after ${timeoutS} s and was killed.`;
    if (stoppedBy === "abort") summary = "Stopped by the user and killed.";
    if (stoppedBy === "memory") summary = memoryMessage;
    const out = captured(stdout);
    const err = captured(stderr);
    const sections = [summary];
    if (out) sections.push(`stdout:\n${out}`);
    if (err) sections.push(`stderr:\n${err}`);
    const failedByItself = stoppedBy === undefined && code !== 0;
    if (failedByItself && envHidden && hasHiddenEnv(ctx.workspace)) sections.push(ENV_HINT);
    // Unsandboxed, the command ran with the network whatever it asked for.
    const network = isUnsandboxed || policy.network;
    // stdout and stderr are in the output already; the UI shows them from there.
    return {
      output: sections.join("\n\n"),
      isError: stoppedBy !== undefined,
      display: { type: "command", command: input.command, exitCode: code, sandboxed: !isUnsandboxed, network },
    };
  },
};
