// connectorFetch: the only way the connectors package reaches the network
// (docs/spec/connectors.md, decision 9; audit rows CN-1 and CN-2). The URLs come
// from the owner and from the servers themselves, so every one, and every
// redirect, must be https to public addresses. The request then goes to the
// address that was checked, with the name kept for Host and for TLS, so a name
// that resolves elsewhere a moment later (DNS rebinding) gets nothing.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type Resolve = (host: string) => Promise<string[]>;
export type NetOptions = {
  // The owner's per-server switch in permissions.json: non-public addresses allowed.
  localAddress: boolean;
  deskPort: number;
  timeoutMs?: number;
  maxBytes?: number;
  resolve?: Resolve;
  fetch?: (url: string, init: BunFetchRequestInit) => Promise<Response>;
};

export const METADATA_LIMITS = { timeoutMs: 15_000, maxBytes: 1_000_000 };
export const TOOL_CALL_LIMITS = { timeoutMs: 120_000, maxBytes: 10_000_000 };
const MAX_REDIRECTS = 3;

// Its message is plain words, safe to show the owner.
export class NetRefused extends Error {}

const NOT_PUBLIC = "Refused: that address is on this machine or a private network. Allow local addresses for this server in Guard rails.";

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

async function systemResolve(host: string): Promise<string[]> {
  const found = await lookup(host, { all: true, verbatim: true });
  return found.map((entry) => entry.address);
}

type Target = { addresses: string[]; isLocal: boolean };

// The system resolver takes no signal and can take seconds (an offline .local
// name) or never answer, so the lookup races the request's timeout and Stop.
function resolveUntil(host: string, opts: NetOptions, signal: AbortSignal): Promise<string[]> {
  const resolving = (opts.resolve ?? systemResolve)(host).catch(() => []);
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  return Promise.race([resolving, aborted]);
}

async function checkTarget(url: URL, opts: NetOptions, signal: AbortSignal): Promise<Target> {
  if (url.username || url.password) throw new NetRefused("Refused: a connector address can't hold a user name or password.");
  const isHttps = url.protocol === "https:";
  if (!isHttps && url.protocol !== "http:") throw new NetRefused("Refused: a connector address must start with https://.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const found = isIP(host) ? [host] : await resolveUntil(host, opts, signal);
  // A zoned address (fe80::1%lo0) can't be written into a URL, so it can never
  // be a target. macOS lists one for localhost, which would also fail the loopback check.
  const addresses = found.filter((ip) => !ip.includes("%"));
  if (addresses.length === 0) throw new Error(`desk couldn't find ${host}.`);
  const isPublic = addresses.every(isPublicAddress);
  if (!isPublic && !opts.localAddress) throw new NetRefused(NOT_PUBLIC);
  const port = Number(url.port || (isHttps ? 443 : 80));
  // Nothing desk serves is an MCP server, and a connector's token has no business there.
  if (!isPublic && port === opts.deskPort) throw new NetRefused("Refused: that is desk's own address, which is never a connector.");
  const isPlainHttpAllowed = opts.localAddress && addresses.every(isLoopbackAddress);
  if (!isHttps && !isPlainHttpAllowed) throw new NetRefused("Refused: a connector address must start with https:// unless it is this machine and allowed in Guard rails.");
  // IPv4 first: Bun's fetch has no separate connect timeout, so an IPv6 address
  // with no route could use up the whole request's time before IPv4 is tried.
  const ipv4 = addresses.filter((ip) => isIP(ip) === 4);
  const ipv6 = addresses.filter((ip) => isIP(ip) === 6);
  return { addresses: [...ipv4, ...ipv6], isLocal: !isPublic };
}

// For a URL desk will use later, such as a token endpoint, so a bad one is
// refused before the owner signs in. connectorFetch still checks it again then.
export async function checkConnectorUrl(url: string, opts: NetOptions): Promise<void> {
  await checkTarget(new URL(url), opts, AbortSignal.timeout(opts.timeoutMs ?? METADATA_LIMITS.timeoutMs));
}

// Errors from the connect step, before anything was sent, so the next address is safe to try.
const CONNECT_FAILED = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL"]);

// Tries each checked address in turn. They all come from the one lookup that
// was checked, so trying the next never asks the resolver again.
async function send(url: URL, target: Target, init: BunFetchRequestInit, opts: NetOptions): Promise<Response> {
  const last = target.addresses.length - 1;
  for (let index = 0; ; index++) {
    try {
      return await sendTo(target.addresses[index]!, url, target, init, opts);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const isConnectError = typeof code === "string" && CONNECT_FAILED.has(code);
      if (index === last || !isConnectError) throw error;
    }
  }
}

// Connects to one checked address. The name goes in Host and as the TLS server
// name, which the certificate is verified against. A local address skips any
// proxy, so a token meant for this machine or network never leaves it.
function sendTo(address: string, url: URL, target: Target, init: BunFetchRequestInit, opts: NetOptions): Promise<Response> {
  const direct = new URL(url);
  direct.hostname = isIP(address) === 6 ? `[${address}]` : address;
  // The URL setter ignores a value it can't hold and keeps the name, which
  // fetch would look up again: the rebinding gap CN-2 closes.
  const hostIsAddress = isIP(direct.hostname.replace(/^\[|\]$/g, "")) !== 0;
  if (!hostIsAddress) throw new Error(`desk couldn't connect to ${address}.`);
  const headers = new Headers(init.headers);
  headers.set("host", url.host);
  const isByName = isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0;
  const tls = isByName ? { serverName: url.hostname } : undefined;
  const proxy = target.isLocal ? { proxy: false as const } : {};
  return (opts.fetch ?? fetch)(direct.toString(), { ...init, ...proxy, headers, redirect: "manual", tls });
}

function tooBig(maxBytes: number): NetRefused {
  return new NetRefused(`Refused: the server's answer is over ${maxBytes / 1_000_000} MB.`);
}

// Counts the bytes as they arrive, so a streamed reply is cut off too.
function limitBody(res: Response, maxBytes: number): Response {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) {
    void res.body?.cancel();
    throw tooBig(maxBytes);
  }
  if (!res.body) return res;
  let seen = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maxBytes) return controller.error(tooBig(maxBytes));
      controller.enqueue(chunk);
    },
  });
  return new Response(res.body.pipeThrough(counter), { status: res.status, statusText: res.statusText, headers: res.headers });
}

// Only a GET follows redirects, each hop checked as the first was. Any other
// method gets the redirect back as its answer, so a body or code never moves.
export async function connectorFetch(url: string, init: BunFetchRequestInit, opts: NetOptions): Promise<Response> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? METADATA_LIMITS.timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const followsRedirects = (init.method ?? "GET").toUpperCase() === "GET";
  const headers = new Headers(init.headers);
  let current = new URL(url);
  for (let hop = 0; ; hop++) {
    const target = await checkTarget(current, opts, signal);
    const res = await send(current, target, { ...init, headers, signal }, opts);
    const location = res.headers.get("location");
    const isRedirect = res.status >= 300 && res.status < 400 && location !== null;
    if (!isRedirect || !followsRedirects) return limitBody(res, opts.maxBytes ?? METADATA_LIMITS.maxBytes);
    void res.body?.cancel();
    if (hop === MAX_REDIRECTS) throw new NetRefused(`Refused: more than ${MAX_REDIRECTS} redirects.`);
    const next = new URL(location, current);
    if (current.protocol === "https:" && next.protocol !== "https:") throw new NetRefused("Refused: a redirect from https to http.");
    // A token goes only to the origin it was sent to.
    if (next.origin !== current.origin) headers.delete("authorization");
    current = next;
  }
}
