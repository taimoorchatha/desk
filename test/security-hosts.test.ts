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

// Named in src/ but never requested.
const NOT_REQUESTED = ["www.apple.com"]; // the launchd plist's DTD identifier, an XML name
const NOT_SHIPPED = ["src/web/preview.html"]; // a static styling sample, not served or bundled

function sendsSection(): string {
  const security = readFileSync(join(checkout, "SECURITY.md"), "utf8");
  const start = security.indexOf(HEADING);
  if (start < 0) return "";
  const end = security.indexOf("\n## ", start + HEADING.length);
  return security.slice(start, end < 0 ? undefined : end);
}

// A whole comment line, or a ` // ...` tail, is prose (often a source citation),
// not a request. `://` never has a space before its slashes, so it survives.
function codeOf(line: string): string {
  const trimmed = line.trim();
  const isCommentLine = trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*") || trimmed.startsWith("<!--");
  if (isCommentLine) return "";
  return line.replace(/(^|\s)\/\/.*$/, "");
}

function isLoopback(host: string): boolean {
  return /^127\.\d+\.\d+\.\d+$/.test(host) || host === "localhost";
}

// Every dotted host in an http(s) literal in shipped source, with one place it appears.
async function hostsInSource(): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for await (const path of new Glob("src/**/*.{ts,tsx,html,css}").scan(checkout)) {
    if (NOT_SHIPPED.includes(path)) continue;
    const lines = readFileSync(join(checkout, path), "utf8").split("\n");
    lines.forEach((line, i) => {
      for (const match of codeOf(line).matchAll(/https?:\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g)) {
        const host = match[1]!.toLowerCase();
        const isSkipped = isLoopback(host) || NOT_REQUESTED.includes(host);
        if (!isSkipped && !found.has(host)) found.set(host, `${path}:${i + 1}`);
      }
    });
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

test("the scan finds the hosts desk is known to reach", async () => {
  const hosts = await hostsInSource();
  for (const host of ["api.github.com", "mcp.notion.com", "auth.openai.com", "storage.googleapis.com"]) expect(hosts.has(host)).toBe(true);
  expect(hosts.has("github.com")).toBe(true);
  // Comment-only citations and loopback addresses are left out.
  expect(hosts.has("help.openai.com")).toBe(false);
  expect(hosts.has("127.0.0.1")).toBe(false);
});

test("every outbound host in src/ is named in SECURITY.md's section", async () => {
  const section = sendsSection();
  const hosts = await hostsInSource();
  const unlisted = [...hosts].filter(([host]) => !names(section, host)).map(([host, where]) => `${host} (${where})`);
  const missingDeps = FROM_DEPENDENCIES.filter((host) => !names(section, host));
  expect([...unlisted, ...missingDeps]).toEqual([]);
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
  const release = await newestRelease({}, noGh);
  expect(release.version).toBe("9.9.9");
  expect(sent.map((each) => each.url)).toEqual(["https://api.github.com/repos/taimoorchatha/desk/releases/latest"]);
  expect([...sent[0]!.headers.keys()]).toEqual(["accept"]);
});
