// This machine's SSH host keys, fingerprinted the way `ssh-keygen -l` prints
// them, so the owner can tell their laptop's first ssh to this box went to
// this box and not to something in the middle. Computed here, spawning nothing.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type HostKey = { type: string; fingerprint: string };

// The names ssh-keygen -l shows, in the order a modern ssh prefers them.
const TYPES: [string, string][] = [
  ["ssh-ed25519", "ED25519"],
  ["ecdsa-sha2-nistp256", "ECDSA"],
  ["ecdsa-sha2-nistp384", "ECDSA"],
  ["ecdsa-sha2-nistp521", "ECDSA"],
  ["ssh-rsa", "RSA"],
];

// "SHA256:" and the unpadded base64 of the SHA-256 of the decoded key blob.
export function fingerprint(keyLine: string): string {
  const blob = Buffer.from(keyLine.trim().split(/\s+/)[1] ?? "", "base64");
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

export function hostKeys(folder = "/etc/ssh"): HostKey[] {
  let lines: string[];
  try {
    const names = readdirSync(folder).filter((name) => /^ssh_host_\w+_key\.pub$/.test(name));
    lines = names.map((name) => readFileSync(join(folder, name), "utf8").trim());
  } catch {
    return [];
  }
  const keys: HostKey[] = [];
  for (const [algorithm, type] of TYPES) {
    const line = lines.find((candidate) => candidate.startsWith(`${algorithm} `));
    if (line) keys.push({ type, fingerprint: fingerprint(line) });
  }
  return keys;
}
