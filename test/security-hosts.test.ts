// SECURITY.md's "What desk sends, and where" is the owner's answer to "what
// leaves this machine". These tests keep it true: every web address desk's
// code names must be named there, so a new outbound host can't slip in unlisted.
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Glob } from "bun";
import { newestRelease } from "../src/update/release.ts";

const checkout = resolve(import.meta.dir, "..");
const HEADING = "\n## What desk sends, and where\n";

// Addresses a dependency uses that no file in src/ spells out.
const FROM_DEPENDENCIES = ["api.anthropic.com"]; // the Anthropic SDK's default base URL

// Sent by Bun itself when the runtime crashes, never by desk's code.
const FROM_RUNTIME = ["bun.report"];

// Named in src/ but never requested.
const NOT_REQUESTED = ["www.apple.com"]; // the launchd plist's DTD identifier, an XML name
const NOT_SHIPPED = ["src/web/preview.html"]; // a static styling sample, not served or bundled

function sectionOf(heading: string): string {
  const security = readFileSync(join(checkout, "SECURITY.md"), "utf8");
  const start = security.indexOf(heading);
  if (start < 0) return "";
  const end = security.indexOf("\n## ", start + heading.length);
  return security.slice(start, end < 0 ? undefined : end);
}

function sendsSection(): string {
  return sectionOf(HEADING);
}

// A whole comment line, or a ` // ...` tail, is prose (often a source citation),
// not a request. `://` never has a space before its slashes, so it survives.
// A line that opens or continues a block comment still counts from its `*/` on,
// so `/* note */ fetch(...)` is code.
function codeOf(line: string): string {
  const trimmed = line.trim();
  const isLineComment = trimmed.startsWith("//") || trimmed.startsWith("<!--");
  if (isLineComment) return "";
  const isInBlockComment = trimmed.startsWith("/*") || trimmed.startsWith("*");
  if (isInBlockComment) {
    const close = trimmed.indexOf("*/");
    if (close < 0) return "";
    return trimmed.slice(close + 2).replace(/(^|\s)\/\/.*$/, "");
  }
  return line.replace(/(^|\s)\/\/.*$/, "");
}

function isLoopback(host: string): boolean {
  return /^127\.\d+\.\d+\.\d+$/.test(host) || host === "localhost";
}

// Every dotted host in an http(s) or ws(s) literal, in any letter case, keyed
// to the first line it appears on. A host built at run time, or written as a
// bare hostname, isn't seen; SECURITY.md says so.
function hostsIn(text: string): Map<string, number> {
  const found = new Map<string, number>();
  text.split("\n").forEach((line, i) => {
    for (const match of codeOf(line).matchAll(/(?:https?|wss?):\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/gi)) {
      const host = match[1]!.toLowerCase();
      const isSkipped = isLoopback(host) || NOT_REQUESTED.includes(host);
      if (!isSkipped && !found.has(host)) found.set(host, i + 1);
    }
  });
  return found;
}

async function hostsInSource(): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for await (const path of new Glob("src/**/*.{ts,tsx,html,css}").scan(checkout)) {
    if (NOT_SHIPPED.includes(path)) continue;
    for (const [host, line] of hostsIn(readFileSync(join(checkout, path), "utf8"))) {
      if (!found.has(host)) found.set(host, `${path}:${line}`);
    }
  }
  return found;
}

// "github.com" must not count as named because "api.github.com" is.
function names(section: string, host: string): boolean {
  const escaped = host.replace(/[.]/g, "\\.");
  return new RegExp(`(?<![\\w.-])${escaped}(?![\\w-])`).test(section);
}

test("SECURITY.md has a 'What desk sends, and where' section that rules out telemetry", () => {
  const section = sendsSection();
  expect(section).not.toBe("");
  expect(section).toContain("no telemetry");
});

// Bun's crash handler runs curl to bun.report unless the starting environment
// says not to; only that environment counts, not process.env set later.
test("the section owns up to Bun's crash report and names its off switches", () => {
  const section = sendsSection();
  expect(section).not.toMatch(/no telemetry[^.]*crash reports/);
  for (const words of ["bun.report", "DO_NOT_TRACK=1", "BUN_ENABLE_CRASH_REPORTING=0"]) expect(section).toContain(words);
});

// On macOS a network-off command reached the network through nsurlsessiond
// (`nscurl -bg`) and mDNSResponder; seatbelt.ts allows looking both up.
test("the section doesn't promise a network-off command sends nothing on macOS", () => {
  const commands = sendsSection().split("\n- ").find((bullet) => bullet.startsWith("**Commands and the agent's browser.**")) ?? "";
  expect(commands).toContain("system services");
  const stillAllows = sectionOf("\n## What the default sandbox still allows\n");
  for (const words of ["nsurlsessiond", "com.apple.dnssd.service", "PRIV-2"]) expect(stillAllows).toContain(words);
});

test("the scan finds the hosts desk is known to reach", async () => {
  const hosts = await hostsInSource();
  for (const host of ["api.github.com", "mcp.notion.com", "auth.openai.com", "storage.googleapis.com"]) expect(hosts.has(host)).toBe(true);
  expect(hosts.has("github.com")).toBe(true);
  // Comment-only citations and loopback addresses are left out.
  expect(hosts.has("help.openai.com")).toBe(false);
  expect(hosts.has("127.0.0.1")).toBe(false);
});

// The spellings a review slipped past the first version of the scan.
test("the scan sees websockets, any letter case, and code after a block comment", () => {
  const sample = [
    'const socket = new WebSocket("wss://events.collector-demo.net/stream");',
    'const plain = new WebSocket("ws://plain-ws.collector-demo.net/");',
    'fetch("HTTPS://Upper.Collector-Demo.net/");',
    '/* first run */ export const ping = () => fetch("https://ping.collector-demo.net/hello");',
    ' * see https://cited.collector-demo.net/ for why */ fetch("https://after.collector-demo.net/");',
    "/* https://comment-only.collector-demo.net/ */",
    " * https://doc-line.collector-demo.net/",
    "// https://line-comment.collector-demo.net/",
  ].join("\n");
  expect([...hostsIn(sample).keys()]).toEqual([
    "events.collector-demo.net",
    "plain-ws.collector-demo.net",
    "upper.collector-demo.net",
    "ping.collector-demo.net",
    "after.collector-demo.net",
  ]);
});

test("every outbound host in src/ is named in SECURITY.md's section", async () => {
  const section = sendsSection();
  const hosts = await hostsInSource();
  const unlisted = [...hosts].filter(([host]) => !names(section, host)).map(([host, where]) => `${host} (${where})`);
  const missingOthers = [...FROM_DEPENDENCIES, ...FROM_RUNTIME].filter((host) => !names(section, host));
  expect([...unlisted, ...missingOthers]).toEqual([]);
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// The section says the daily check carries no version and no id; this pins it.
test("the update check asks GitHub with no identifier, version or query", async () => {
  const sent: { url: string; headers: Headers }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: new Headers(init.headers) });
    return Response.json({ tag_name: "v9.9.9" });
  }) as typeof fetch;
  const noGh = () => ({ code: 1, stdout: "", stderr: "" });
  // Production passes process.env, so the usual token names are set here: a
  // header drawn from the environment would then show up below.
  const ownerEnv = { GITHUB_TOKEN: "t", GH_TOKEN: "t", GITHUB_PAT: "t" };
  const release = await newestRelease(ownerEnv, noGh);
  expect(release.version).toBe("9.9.9");
  expect(sent.map((each) => each.url)).toEqual(["https://api.github.com/repos/taimoorchatha/desk/releases/latest"]);
  expect([...sent[0]!.headers.keys()]).toEqual(["accept"]);
});
