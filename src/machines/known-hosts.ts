// desk's own known_hosts: each machine's key pinned under the alias
// desk-<machine id>, first learnt by a probe that logs in with nothing, and
// trusted only when the owner says so. The file is rebuilt from the log.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Machine } from "./records.ts";
import { knownHostsPath, runKeygen, runSsh, sshOptions } from "./ssh.ts";

export type SshConfig = { hostname: string; port: number; user: string };
export type HostKey = { keyLine: string; type: string; fingerprint: string; yours: "matches" | "differs" | "none" };
type Programs = { ssh?: string; keygen?: string; timeoutMs?: number };

// Settings that would open a forward or let a command decide which host keys
// are trusted; desk refuses a destination whose config adds one.
const REFUSED = ["localforward", "remoteforward", "dynamicforward", "knownhostscommand"];
const KEY_TYPE = /^[a-z0-9@.-]+$/;
const KEY_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;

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
  // A fresh folder, so the throwaway file trusts nothing that was there before.
  const folder = mkdtempSync(join(tmpdir(), "desk-probe-"));
  const file = join(folder, "known_hosts");
  writeFileSync(file, "", { mode: 0o600 });
  try {
    const result = await runSsh([...sshOptions(machine.id, file, "probe"), "-n", "--", machine.dest, "true"], opts);
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
    const fields = lines.length === 1 ? lines[0]!.split(" ") : [];
    const [alias, type = "", blob = ""] = fields;
    const isKeyLine = fields.length === 3 && alias === `desk-${machine.id}` && KEY_TYPE.test(type) && KEY_BLOB.test(blob);
    if (!isKeyLine) throw new Error(`${machine.dest} offered no host key desk could read: ${result.stderr.trim()}`);
    const keyLine = `${alias} ${type} ${blob}`;
    return { keyLine, type, fingerprint: fingerprint(keyLine), yours: await yourVerdict(type, blob, where, opts) };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// What the owner's own ssh already trusts for this host, read only.
async function yourVerdict(type: string, blob: string, where: SshConfig, opts: Programs): Promise<HostKey["yours"]> {
  const name = where.port === 22 ? where.hostname : `[${where.hostname}]:${where.port}`;
  const yours = join(process.env.HOME ?? "", ".ssh", "known_hosts");
  const result = await runKeygen(["-F", name, "-f", yours], { keygen: opts.keygen });
  const keys = result.stdout.split("\n").filter((line) => line !== "" && !line.startsWith("#")).map((line) => line.split(" "));
  if (keys.some((key) => key[1] === type && key[2] === blob)) return "matches";
  if (keys.some((key) => key[1] === type)) return "differs";
  return "none";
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
