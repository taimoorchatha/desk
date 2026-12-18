// The SSH tunnel to one machine's desk (docs/spec/cloud.md, Increment 2, FD):
// this laptop's 127.0.0.1:<port> forwarded to the box's own 127.0.0.1:<port>.
// ssh's remote command is `cat`, reading a pipe desk holds. When desk exits
// for any reason, a crash included, the pipe closes and `cat` ends. ssh ends
// with it unless a connection is still open through the forward: OpenSSH then
// lives on, and keeps the port, until that connection closes. So each ssh's
// pid is kept in a file, and the next desk waits for a port its own old
// tunnel holds instead of giving up on it as a stranger's. It doesn't end
// that ssh: nothing here can check that a pid is still the same program.
import type { FileSink } from "bun";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkConfig } from "./known-hosts.ts";
import { knownHostsPath, offersOtherKey, spawnSsh, sshOptions } from "./ssh.ts";

export type TunnelState = "connecting" | "up" | "offline" | "host-key-changed" | "port-taken" | "stopped";
export type TunnelOptions = { home: string; ssh?: string; retryMs?: number; answerWaitMs?: number };
// firstTry is true once the first ssh carries a request, false when it ends without one.
// why is one line for the owner when the last try was refused before any ssh started.
// port is the laptop port it was opened for; it never changes, so a machine whose port moved needs a new tunnel.
export type Tunnel = { state: () => TunnelState; why: () => string | null; port: number; firstTry: Promise<boolean>; stop: () => Promise<void> };
// port-held: taken by the ssh of a desk before this one; port-taken: by anything else.
type Ended = "port-taken" | "port-held" | "host-key-changed" | "dropped" | "failed";

const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 60_000;
const ANSWER_WAIT_MS = 30_000;
const POLL_MS = 200;
// What ssh itself logs when the box's key isn't the one pinned for it.
const KEY_CHANGED = ["REMOTE HOST IDENTIFICATION HAS CHANGED", "Host key verification failed"];

export function isPortFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

// Any HTTP answer means the box's desk is at the other end; with no session it says 401.
function answers(port: number): Promise<boolean> {
  const request = fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(2_000) });
  return request.then(() => true, () => false);
}

async function discard(stream: ReadableStream<Uint8Array>) {
  for await (const _chunk of stream) {
    // Dropped: a box that floods must not fill desk's memory.
  }
}

// Drops what `cat` sends back, and calls `onToken` once the token desk wrote
// has come back through the pipe.
async function watchFor(stream: ReadableStream<Uint8Array>, token: string, onToken: () => void) {
  const decoder = new TextDecoder();
  let tail = "";
  let hasSeen = false;
  for await (const chunk of stream) {
    if (hasSeen) continue;
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-4 * token.length);
    hasSeen = tail.includes(token);
    if (hasSeen) onToken();
  }
}

export function openTunnel(machine: { id: string; dest: string; port: number }, opts: TunnelOptions): Tunnel {
  let state: TunnelState = "connecting";
  let why: string | null = null;
  let child: ReturnType<typeof spawnSsh> | null = null;
  let wake = () => {};
  let settleFirst = (_up: boolean) => {};
  const firstTry = new Promise<boolean>((resolve) => (settleFirst = resolve));
  const isStopped = () => state === "stopped";
  const machinesFolder = join(opts.home, "machines");
  const pidFile = join(machinesFolder, `${machine.id}.tunnel.pid`);

  // Whether the ssh an earlier desk started for this machine still runs.
  function isOldTunnelRunning(): boolean {
    try {
      const pid = Number(readFileSync(pidFile, "utf8"));
      // An empty file reads as pid 0, which would ask about desk's own group.
      if (!(pid > 1)) return false;
      // Signal 0 sends nothing: it only asks whether the process is there.
      process.kill(pid, 0);
      return true;
    } catch {
      return false; // no file, or no such process
    }
  }

  function pause(ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  // One ssh, from its start to its exit.
  async function attempt(logFile: string): Promise<Ended> {
    // Asked before the port is probed: an old ssh frees its port before its pid
    // goes, so one that ends between the two checks reads as held, and is
    // tried again. Asked after, it would read as a stranger's port, which is final.
    const wasOldTunnelRunning = isOldTunnelRunning();
    if (!(await isPortFree(machine.port))) {
      if (!wasOldTunnelRunning) return "port-taken";
      why = `port ${machine.port} is still held by the tunnel of a desk that was killed; it frees when what is open through it closes`;
      return "port-held";
    }
    // Checked before every ssh, not only when the machine was added. This is
    // the one ssh that keeps its forwards, so a Host block that gained one
    // since would ride on it, and could listen beyond 127.0.0.1.
    why = await checkConfig(machine.dest, { ssh: opts.ssh }).then(() => null, (error: Error) => error.message);
    if (why !== null) return "failed";
    const forward = `127.0.0.1:${machine.port}:127.0.0.1:${machine.port}`;
    const fixed = sshOptions(machine.id, knownHostsPath(opts.home), "tunnel");
    const args = [...fixed, "-o", "ExitOnForwardFailure=yes", "-o", "GatewayPorts=no", "-E", logFile, "-L", forward, "--", machine.dest, "cat"];
    mkdirSync(machinesFolder, { recursive: true, mode: 0o700 });
    const ssh = spawnSsh(args, { ssh: opts.ssh, stdin: "pipe" });
    child = ssh;
    writeFileSync(pidFile, String(ssh.pid));
    // An echo through desk's own ssh, before any HTTP: a stranger that took
    // the port after the probe answers HTTP too, but can't send this back.
    const token = randomBytes(8).toString("hex");
    let isEchoed = false;
    void watchFor(ssh.stdout, token, () => (isEchoed = true));
    void discard(ssh.stderr);
    const pipe = ssh.stdin as FileSink;
    try {
      pipe.write(token + "\n");
      void Promise.resolve(pipe.flush()).catch(() => {});
    } catch {
      // An ssh that is already gone ends the loop below with its exit.
    }
    let hasExited = false;
    void ssh.exited.then(() => {
      hasExited = true;
      wake();
    });

    let wasUp = false;
    const giveUpAt = Date.now() + (opts.answerWaitMs ?? ANSWER_WAIT_MS);
    while (!hasExited && !isStopped() && !wasUp) {
      wasUp = isEchoed && (await answers(machine.port));
      // Connected, but nothing answers on the box: start over, so the first
      // try ends and a forward that carries nothing isn't held open.
      if (!wasUp && Date.now() > giveUpAt) ssh.kill();
      if (!wasUp) await pause(POLL_MS);
    }
    if (wasUp && !isStopped()) {
      state = "up";
      settleFirst(true);
    }
    // A stop that came before this ssh started found nothing to end.
    if (isStopped()) ssh.kill();
    const exitCode = await ssh.exited;
    child = null;
    rmSync(pidFile, { force: true });
    const log = readFileSync(logFile, "utf8");
    const saysKeyChanged = KEY_CHANGED.some((text) => log.includes(text));
    // The message only says a check is worth making; the keys decide (see offersOtherKey).
    if (exitCode === 255 && saysKeyChanged && (await offersOtherKey(machine, opts.home, opts.ssh))) return "host-key-changed";
    return wasUp ? "dropped" : "failed";
  }

  // ssh's own messages go to a file in a fresh 0700 folder, as in runRemote:
  // the box can't write there, so it can neither fake nor hide a changed key.
  async function attemptWithLog(): Promise<Ended> {
    const folder = mkdtempSync(join(tmpdir(), "desk-tunnel-log-"));
    const logFile = join(folder, "ssh.log");
    writeFileSync(logFile, "", { mode: 0o600 });
    try {
      return await attempt(logFile);
    } catch {
      return "failed";
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  async function run() {
    let retryMs = opts.retryMs ?? FIRST_RETRY_MS;
    while (!isStopped()) {
      const ended = await attemptWithLog();
      if (isStopped()) break;
      // Never retried: a changed key may be someone in the middle, and a port
      // a stranger took stays taken until the owner frees it. A port desk's own
      // old tunnel holds frees by itself, so that one is tried again.
      const isFinal = ended === "host-key-changed" || ended === "port-taken";
      state = isFinal ? ended : "offline";
      if (ended === "port-held") state = "port-taken";
      // After the state is set, so whoever waited on the first try reads why it failed.
      settleFirst(false);
      if (isFinal) return;
      if (ended === "dropped") retryMs = opts.retryMs ?? FIRST_RETRY_MS;
      await pause(retryMs);
      retryMs = Math.min(retryMs * 2, LAST_RETRY_MS);
    }
    settleFirst(false);
  }
  const ended = run();

  async function stop() {
    state = "stopped";
    child?.kill();
    wake();
    await ended;
  }

  return { state: () => state, why: () => why, port: machine.port, firstTry, stop };
}
