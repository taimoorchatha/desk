// connectorFetch: the only way the connectors package reaches the network
// (docs/spec/connectors.md, decision 9; audit rows CN-1 and CN-2). The URLs come
// from the owner and from the servers themselves, so every one, and every
// redirect, must be https to public addresses. The request then goes to the
// address that was checked, with the name kept for Host and for TLS, so a name
// that resolves elsewhere a moment later (DNS rebinding) gets nothing.
import { isIP } from "node:net";

// Everything a connector may never reach unless the owner allows it: this
// network, private and shared ranges (cloud metadata, Tailscale), documentation,
// benchmarking, multicast and reserved space.
const BLOCKED_V4: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function v4Number(ip: string): number {
  return ip.split(".").reduce((total, part) => total * 256 + Number(part), 0);
}

function isPublicV4(value: number): boolean {
  return !BLOCKED_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return Math.floor(value / size) === Math.floor(v4Number(base) / size);
  });
}

// Eight 16-bit groups, with "::" expanded and a dotted IPv4 tail turned into two groups.
function v6Groups(ip: string): number[] {
  let text = ip;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const value = v4Number(tail);
    text = `${text.slice(0, lastColon + 1)}${Math.floor(value / 65536).toString(16)}:${(value % 65536).toString(16)}`;
  }
  const [head, rest] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = rest ? rest.split(":") : [];
  const missing = rest === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(missing).fill("0"), ...right].map((group) => parseInt(group, 16));
}

// IPv6 is allowed, not blocked: only global unicast (2000::/3) counts as public,
// less its special blocks. Mapped and NAT64 forms are judged by their IPv4 address.
export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return isPublicV4(v4Number(ip));
  const hasZone = ip.includes("%");
  if (isIP(ip) !== 6 || hasZone) return false;
  const groups = v6Groups(ip);
  const embeddedV4 = groups[6]! * 65536 + groups[7]!;
  const isMapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  const isNat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0);
  if (isMapped || isNat64) return isPublicV4(embeddedV4);
  const isGlobalUnicast = (groups[0]! & 0xe000) === 0x2000;
  const isIetfOrDocs = groups[0] === 0x2001 && (groups[1]! < 0x200 || groups[1] === 0xdb8);
  const isNewDocs = groups[0] === 0x3fff && groups[1]! < 0x1000;
  const is6to4 = groups[0] === 0x2002;
  return isGlobalUnicast && !isIetfOrDocs && !isNewDocs && !is6to4;
}

export function isLoopbackAddress(ip: string): boolean {
  if (isIP(ip) === 4) return ip.startsWith("127.");
  const groups = v6Groups(ip);
  const isMapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (isMapped) return Math.floor(groups[6]! / 256) === 127;
  return groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
}
