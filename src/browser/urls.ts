// Which URLs and addresses the agent's browser may reach. Pure: the tool checks
// a URL before it navigates, and the host runs the same rules on every request.
import { fileURLToPath } from "node:url";

export interface UrlRules {
  localPorts: number[]; // from the owner's permissions.json, never from a chat
  fileRefusal: (path: string) => string | undefined; // why the workspace refuses a path, or nothing if it allows it; passed in so this stays pure
}
export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };
export type AddressClass = "public" | "loopback" | "private" | "link-local" | "unspecified";

export const CLOSED = "localhost and private addresses are closed to the browser. The owner can open a local port with browser.localPorts in permissions.json.";
const refuse = (reason: string): UrlCheck => ({ ok: false, reason });

function v4Class([a = 0, b = 0]: number[]): AddressClass {
  if (a === 0) return "unspecified";
  if (a === 127) return "loopback";
  if (a === 169 && b === 254) return "link-local";
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  return isPrivate ? "private" : "public";
}

// `host` is the compressed hex form that URL produces, without brackets.
function v6Groups(host: string): number[] {
  const [head, tail] = host.split("::");
  const parse = (part?: string) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const first = parse(head);
  if (tail === undefined) return first;
  const last = parse(tail);
  return [...first, ...new Array<number>(8 - first.length - last.length).fill(0), ...last];
}

function v6Class(groups: number[]): AddressClass {
  const [g0 = 0, g1 = 0, , , , g5 = 0, g6 = 0, g7 = 0] = groups;
  const startsZero = groups.slice(0, 5).every((x) => x === 0);
  if (startsZero && g5 === 0 && g6 === 0 && g7 === 0) return "unspecified";
  if (startsZero && g5 === 0 && g6 === 0 && g7 === 1) return "loopback";
  const isMappedV4 = startsZero && (g5 === 0xffff || g5 === 0);
  const isNat64 = g0 === 0x64 && g1 === 0xff9b && groups.slice(2, 6).every((x) => x === 0);
  if (isMappedV4 || isNat64) return v4Class([g6 >> 8, g6 & 255]);
  if ((g0 & 0xfe00) === 0xfc00) return "private";
  if ((g0 & 0xffc0) === 0xfe80) return "link-local";
  return "public";
}

// Takes a URL hostname or a bare IP such as the host sees from serverAddr().
export function classifyHost(raw: string): AddressClass {
  const bracketed = raw.includes(":") && !raw.startsWith("[") ? `[${raw}]` : raw;
  let host: string;
  try {
    host = new URL(`http://${bracketed}`).hostname.replace(/\.$/, "");
  } catch {
    return "unspecified";
  }
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  if (host.startsWith("[")) return v6Class(v6Groups(host.slice(1, -1)));
  const octets = host.split(".").map(Number);
  const isIPv4 = octets.length === 4 && octets.every(Number.isInteger);
  return isIPv4 ? v4Class(octets) : "public";
}

// Runs after a page loads, on the address the browser really connected to. A public
// name that landed on a local address (DNS rebinding) is refused even on a listed
// port: loopback is open only when the URL itself named a loopback host.
export function addressAllowed(urlHost: string, ip: string, port: number, rules: UrlRules): boolean {
  const ipKind = classifyHost(ip);
  if (ipKind === "public") return true;
  const urlNamedLoopback = classifyHost(urlHost) === "loopback";
  return urlNamedLoopback && ipKind === "loopback" && rules.localPorts.includes(port);
}

function checkFile(url: URL, rules: UrlRules): UrlCheck {
  const isLocalHost = url.hostname === "" || url.hostname === "localhost";
  if (!isLocalHost) return refuse("file: URLs must name a file inside the workspace.");
  let path = "";
  try {
    path = fileURLToPath(url);
  } catch {
    return refuse("That file: URL isn't a plain path.");
  }
  const reason = rules.fileRefusal(path);
  return reason === undefined ? { ok: true, url } : refuse(reason);
}

export function checkUrl(raw: string, rules: UrlRules): UrlCheck {
  if (raw.length > 4096) return refuse("The URL is longer than 4,096 characters.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return refuse("That isn't a valid URL.");
  }
  if (url.protocol === "file:") return checkFile(url, rules);
  if (url.protocol !== "http:" && url.protocol !== "https:") return refuse("Only http:, https: and file: URLs are allowed.");
  if (url.username || url.password) return refuse("URLs with user:password@ are refused.");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return addressAllowed(url.hostname, url.hostname, port, rules) ? { ok: true, url } : refuse(CLOSED);
}

// Whether the browser already sits on, or got something from, a URL the rules
// refuse: a redirect hop is never routed (open question 9). about: and data:
// load nothing from the network; a blob: URL belongs to the origin inside it.
export function isRefused(url: string, rules: UrlRules): boolean {
  const inner = url.replace(/^blob:/i, "");
  return /^(https?|file):/i.test(inner) && !checkUrl(inner, rules).ok;
}
