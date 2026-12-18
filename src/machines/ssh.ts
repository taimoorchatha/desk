// The only file that starts ssh or ssh-keygen. Every run gets the same fixed
// options, a small environment and capped, cleaned output, so a box can't
// steer desk's ssh, read desk's secrets or write to the owner's terminal.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type RunResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean };
export type RemoteResult = RunResult & { hostKeyChanged: boolean };
export type RunOptions = { ssh?: string; stdinFile?: string; timeoutMs?: number };
type Stdin = "pipe" | "ignore" | { file: string };

const SSH = "/usr/bin/ssh";
const SSH_KEYGEN = "/usr/bin/ssh-keygen";
const OUTPUT_CAP = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const KILL_AFTER_MS = 2_000;
const KEPT_ENV = ["HOME", "USER", "LOGNAME", "PATH", "SSH_AUTH_SOCK"];
// ssh joins the words into one line for the box's shell; with only these
// characters, whichever shell it is sees exactly the words desk meant.
const SAFE_WORD = /^[A-Za-z0-9._/:=@+,-]+$/;
const KEY_CHANGED = ["REMOTE HOST IDENTIFICATION HAS CHANGED", "Host key verification failed"];
const KEY_TYPE = /^[a-z0-9@.-]+$/;
const KEY_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;

export function knownHostsPath(home: string): string {
  return join(home, "machines", "known_hosts");
}

// `probe` logs in with nothing and accepts any key into a throwaway file;
// `tunnel` keeps the one forward the tunnel asks for. ssh takes the first
// value it sees for an option, and these come before the owner's config.
// KnownHostsCommand=none needs OpenSSH 8.5 or later; an older ssh refuses to
// start, which fails closed rather than letting a config pick trusted keys.
// LogLevel=ERROR so a quiet config can't hide a changed host key.
export function sshOptions(machineId: string, knownHosts: string, kind: "command" | "probe" | "tunnel"): string[] {
  const options = [
    "BatchMode=yes",
    `StrictHostKeyChecking=${kind === "probe" ? "accept-new" : "yes"}`,
    `UserKnownHostsFile=${knownHosts}`,
    "GlobalKnownHostsFile=/dev/null",
    "KnownHostsCommand=none",
    "LogLevel=ERROR",
    `HostKeyAlias=desk-${machineId}`,
    "CheckHostIP=no",
    "UpdateHostKeys=no",
    "VerifyHostKeyDNS=no",
    "ForwardAgent=no",
    "ForwardX11=no",
    "ForwardX11Trusted=no",
    "Tunnel=no",
    "PermitLocalCommand=no",
    "ControlMaster=no",
    "ControlPath=none",
    "ConnectTimeout=15",
    "ServerAliveInterval=15",
    "ServerAliveCountMax=3",
  ];
  if (kind !== "tunnel") options.push("ClearAllForwardings=yes");
  if (kind === "probe") {
    const loginsOff = ["PubkeyAuthentication", "PasswordAuthentication", "KbdInteractiveAuthentication", "GSSAPIAuthentication", "HostbasedAuthentication"];
    // Unhashed, so the probe can find the line under desk's alias.
    options.push(...loginsOff.map((name) => `${name}=no`), "HashKnownHosts=no");
  }
  return [...options.flatMap((option) => ["-o", option]), "-T"];
}

// C0 and C1 controls and DEL, except newline and tab; escape sequences go
// whole, so a box can't retitle the terminal or write the clipboard (OSC 52).
export function cleanOutput(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

// Tests point ssh and ssh-keygen at fakes. Outside a test run a given program
// is refused, so no caller can make this file start something other than the
// two it is allowed (the spawn audit allows this file for just that).
function programFor(given: string | undefined, fixed: string): string {
  if (given === undefined) return fixed;
  if (process.env.NODE_ENV !== "test") throw new Error(`${fixed} is the only program ssh.ts starts`);
  return given;
}

function smallEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of KEPT_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export function spawnSsh(args: string[], opts: { ssh?: string; stdin?: Stdin } = {}) {
  return start(programFor(opts.ssh, SSH), args, opts.stdin ?? "ignore");
}

function start(program: string, args: string[], stdin: Stdin) {
  const input = typeof stdin === "string" ? stdin : Bun.file(stdin.file);
  return Bun.spawn([program, ...args], { env: smallEnv(), stdin: input, stdout: "pipe", stderr: "pipe" });
}

async function readCapped(stream: ReadableStream<Uint8Array>): Promise<string> {
  const kept: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    // Keep reading past the cap, so the program never blocks on a full pipe.
    if (size >= OUTPUT_CAP) continue;
    const part = chunk.subarray(0, OUTPUT_CAP - size);
    kept.push(part);
    size += part.length;
  }
  return cleanOutput(new TextDecoder().decode(Buffer.concat(kept)));
}

async function finish(child: ReturnType<typeof start>, timeoutMs: number): Promise<RunResult> {
  let timedOut = false;
  let killTimer: Timer | undefined;
  const termTimer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
  }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([readCapped(child.stdout), readCapped(child.stderr), child.exited]);
  clearTimeout(termTimer);
  clearTimeout(killTimer);
  return { exitCode, stdout, stderr, timedOut };
}

export async function runSsh(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const stdin: Stdin = opts.stdinFile === undefined ? "ignore" : { file: opts.stdinFile };
  const child = spawnSsh(args, { ssh: opts.ssh, stdin });
  return finish(child, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
}

export async function runKeygen(args: string[], opts: { keygen?: string } = {}): Promise<RunResult> {
  return finish(start(programFor(opts.keygen, SSH_KEYGEN), args, "ignore"), DEFAULT_TIMEOUT_MS);
}

// The key a box offers: a login with nothing, the key ssh shows kept in a
// throwaway file under desk's alias. `onlyType` asks for that key type, as a
// real ssh does when its known_hosts holds one.
export async function readOfferedKey(machine: { id: string; dest: string }, opts: RunOptions & { onlyType?: string } = {}) {
  if (opts.onlyType !== undefined && !KEY_TYPE.test(opts.onlyType)) throw new Error(`${opts.onlyType} is not a host key type`);
  // A fresh folder, so the throwaway file trusts nothing that was there before.
  const folder = mkdtempSync(join(tmpdir(), "desk-probe-"));
  const file = join(folder, "known_hosts");
  writeFileSync(file, "", { mode: 0o600 });
  try {
    // rsa-sha2-* is what OpenSSH 8.8 and later sign with for an ssh-rsa key.
    const algorithms = opts.onlyType === "ssh-rsa" ? "rsa-sha2-512,rsa-sha2-256" : opts.onlyType;
    const only = algorithms === undefined ? [] : ["-o", `HostKeyAlgorithms=${algorithms}`];
    const result = await runSsh([...only, ...sshOptions(machine.id, file, "probe"), "-n", "--", machine.dest, "true"], opts);
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
    const fields = lines.length === 1 ? lines[0]!.split(" ") : [];
    const [alias, type = "", blob = ""] = fields;
    const isKeyLine = fields.length === 3 && alias === `desk-${machine.id}` && KEY_TYPE.test(type) && KEY_BLOB.test(blob);
    if (!isKeyLine) throw new Error(`${machine.dest} offered no host key desk could read: ${result.stderr.trim()}`);
    return { keyLine: `${alias} ${type} ${blob}`, type, blob };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// Whether the box now offers a key other than the ones pinned for it. ssh's
// message is only a hint that a probe is worth making: a box can put those
// words into text that reaches ssh's log (the algorithms it says it offers),
// so only a different key, asked for again here, counts. The probe asks for
// the pinned key's type first, so a box that holds several keys shows the
// right one. A box that then shows no key of that type is asked again for
// any: one that offers only another type is not the box that was trusted. A
// box that can't be asked at all is not called changed; ssh refused it either way.
export async function offersOtherKey(machine: { id: string; dest: string }, home: string, ssh?: string): Promise<boolean> {
  let pinned: string[] = [];
  try {
    pinned = readFileSync(knownHostsPath(home), "utf8").split("\n").filter((line) => line.startsWith(`desk-${machine.id} `));
  } catch {
    return false; // nothing is pinned yet
  }
  const type = pinned[0]?.split(" ")[1] ?? "";
  if (!KEY_TYPE.test(type)) return false;
  const sameType = await readOfferedKey(machine, { ssh, onlyType: type }).catch(() => null);
  const offered = sameType ?? (await readOfferedKey(machine, { ssh }).catch(() => null));
  return offered !== null && !pinned.includes(offered.keyLine);
}

export async function runRemote(
  machine: { id: string; dest: string },
  words: string[],
  opts: RunOptions & { home: string },
): Promise<RemoteResult> {
  const hasBadWord = words.some((word) => !SAFE_WORD.test(word));
  if (words.length === 0 || hasBadWord) throw new Error("refused a remote command word outside [A-Za-z0-9._/:=@+,-]");

  // The box's stderr and exit status reach us mixed with ssh's own, so a box
  // could print the changed-key warning and exit 255. ssh's own messages go
  // to a file in a fresh 0700 folder instead, which the box can't write.
  const folder = mkdtempSync(join(tmpdir(), "desk-ssh-log-"));
  const logFile = join(folder, "ssh.log");
  writeFileSync(logFile, "", { mode: 0o600 });
  try {
    const noStdin = opts.stdinFile === undefined ? ["-n"] : [];
    const options = sshOptions(machine.id, knownHostsPath(opts.home), "command");
    const result = await runSsh([...options, "-E", logFile, ...noStdin, "--", machine.dest, ...words], opts);
    const log = cleanOutput(readFileSync(logFile).subarray(0, OUTPUT_CAP).toString());
    const saysKeyChanged = KEY_CHANGED.some((text) => log.includes(text));
    const hostKeyChanged = result.exitCode === 255 && saysKeyChanged && (await offersOtherKey(machine, opts.home, opts.ssh));
    return { ...result, stderr: result.stderr + log, hostKeyChanged };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
