// desk's own known_hosts: each machine's key pinned under the alias
// desk-<machine id>, first learnt by a probe that logs in with nothing, and
// trusted only when the owner says so. The file is rebuilt from the log.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Machine } from "./records.ts";
import { knownHostsPath, readOfferedKey, runKeygen, runSsh } from "./ssh.ts";

export type SshConfig = { hostname: string; port: number; user: string };
export type HostKey = { keyLine: string; type: string; fingerprint: string; yours: "matches" | "differs" | "none" };
type Programs = { ssh?: string; keygen?: string; timeoutMs?: number };

// Settings that would open a forward or let a command decide which host keys
// are trusted; desk refuses a destination whose config adds one.
const REFUSED = ["localforward", "remoteforward", "dynamicforward", "knownhostscommand"];

export async function checkConfig(dest: string, opts: Programs = {}): Promise<SshConfig> {
  const result = await runSsh(["-G", "--", dest], opts);
  if (result.exitCode !== 0) throw new Error(`ssh -G ${dest} failed: ${result.stderr.trim()}`);
  const settings = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0) settings.set(line.slice(0, space).toLowerCase(), line.slice(space + 1).trim());
  }
  const refused = REFUSED.filter((name) => (settings.get(name) ?? "") !== "");
  if (refused.length > 0) {
    throw new Error(`your ~/.ssh/config gives ${dest} ${refused.join(", ")}; desk won't use a destination that does`);
  }
  return { hostname: settings.get("hostname") ?? "", port: Number(settings.get("port") ?? 22), user: settings.get("user") ?? "" };
}

// SHA256:<unpadded base64>, as `ssh-keygen -l` prints it.
export function fingerprint(keyLine: string): string {
  const blob = Buffer.from(keyLine.split(" ")[2] ?? "", "base64");
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

export async function probeHostKey(machine: { id: string; dest: string }, where: SshConfig, opts: Programs = {}): Promise<HostKey> {
  const { keyLine, type, blob } = await readOfferedKey(machine, opts);
  return { keyLine, type, fingerprint: fingerprint(keyLine), yours: await yourVerdict(machine, { type, blob }, where, opts) };
}

// What the owner's own ssh already trusts for this host, read only. Keys are
// compared type by type: a box holds several, and the owner's file may hold
// one the probe didn't negotiate (OpenSSH before 8.5 recorded ecdsa). So the
// box is asked for each type the owner's ssh holds. It differs when the box
// offers that type with another key, or no longer offers it.
async function yourVerdict(machine: { id: string; dest: string }, offered: { type: string; blob: string }, where: SshConfig, opts: Programs): Promise<HostKey["yours"]> {
  const name = where.port === 22 ? where.hostname : `[${where.hostname}]:${where.port}`;
  const yours = join(process.env.HOME ?? "", ".ssh", "known_hosts");
  const result = await runKeygen(["-F", name, "-f", yours], { keygen: opts.keygen });
  const lines = result.stdout.split("\n").filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("@"));
  const keys = lines.map((line) => line.split(" ")).map(([, type = "", blob = ""]) => ({ type, blob }));
  if (keys.length === 0) return "none";
  if (keys.some((key) => key.type === offered.type && key.blob === offered.blob)) return "matches";
  const otherTypes = [...new Set(keys.map((key) => key.type))].filter((type) => type !== offered.type);
  for (const type of otherTypes) {
    const sameType = await readOfferedKey(machine, { ...opts, onlyType: type }).catch(() => null);
    if (sameType !== null && keys.some((key) => key.type === type && key.blob === sameType.blob)) return "matches";
  }
  return "differs";
}

export function writeKnownHosts(home: string, machines: Machine[]): void {
  const file = knownHostsPath(home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  chmodSync(dirname(file), 0o700);
  const lines = machines.filter((machine) => !machine.removed && machine.trusted).map((machine) => machine.trusted!.keyLine + "\n");
  // A temporary name, then a rename, so ssh never reads a half-written file.
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, lines.join(""), { mode: 0o600 });
  renameSync(temporary, file);
}
