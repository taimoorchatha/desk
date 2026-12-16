// Runs install.sh against a local stand-in for GitHub's release downloads,
// with a throwaway HOME, so nothing touches the real ~/.local/bin.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../install.sh");
const hostTarget = `${process.platform}-${process.arch}`;
const targets = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];

let files = new Map<string, string>();
const requested: string[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    requested.push(path);
    const file = path.split("/").pop()!;
    const isReleasePath = path.startsWith("/latest/download/") || path.startsWith("/download/v9.9.9/");
    const body = files.get(file);
    if (!isReleasePath || body === undefined) return new Response("not found", { status: 404 });
    return new Response(body);
  },
});
afterAll(() => server.stop(true));

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// A release with a different fake binary per target and a matching SHASUMS256.txt.
function publish(opts: { wrongHashFor?: string } = {}) {
  files = new Map();
  const lines: string[] = [];
  for (const target of targets) {
    const name = `desk-9.9.9-${target}`;
    const body = `#!/bin/sh\necho desk for ${target}\n`;
    files.set(name, body);
    const hash = target === opts.wrongHashFor ? sha256("something else") : sha256(body);
    lines.push(`${hash}  ${name}`);
  }
  files.set("SHASUMS256.txt", lines.join("\n") + "\n");
}

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-install-"));
  requested.length = 0;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function install(env: Record<string, string | undefined> = {}, pathPrefix = "") {
  const proc = Bun.spawn(["sh", script], {
    env: { HOME: home, PATH: pathPrefix + "/usr/bin:/bin:/usr/sbin:/sbin", DESK_DOWNLOAD_BASE: server.url.href.replace(/\/$/, ""), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

const installed = () => join(home, ".local/bin/desk");

test("installs the binary for this platform from the latest release", async () => {
  publish();
  const result = await install();
  expect(result.code).toBe(0);
  expect(readFileSync(installed(), "utf8")).toBe(`#!/bin/sh\necho desk for ${hostTarget}\n`);
  expect(statSync(installed()).mode & 0o777).toBe(0o755);
  expect(requested).toEqual(["/latest/download/SHASUMS256.txt", `/latest/download/desk-9.9.9-${hostTarget}`]);
  expect(result.out).toContain("export PATH=");
});

test("DESK_VERSION picks that release", async () => {
  publish();
  const result = await install({ DESK_VERSION: "9.9.9" });
  expect(result.code).toBe(0);
  expect(requested).toEqual(["/download/v9.9.9/SHASUMS256.txt", `/download/v9.9.9/desk-9.9.9-${hostTarget}`]);
});

test("a checksum mismatch is refused and nothing is installed", async () => {
  publish({ wrongHashFor: hostTarget });
  const result = await install();
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("checksum mismatch");
  expect(existsSync(installed())).toBe(false);
  expect(existsSync(join(home, ".local/bin/.desk.installing"))).toBe(false);
});

function fakeUname(os: string, cpu: string): string {
  const bin = join(home, "fake-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "uname"), `#!/bin/sh\nif [ "$1" = -s ]; then echo ${os}; else echo ${cpu}; fi\n`);
  chmodSync(join(bin, "uname"), 0o755);
  return bin + ":";
}

test("an unknown operating system is refused before any download", async () => {
  publish();
  const result = await install({}, fakeUname("Plan9", "x86_64"));
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("no binary for the operating system 'Plan9'");
  expect(requested).toEqual([]);
  expect(existsSync(installed())).toBe(false);
});

test("an unknown CPU is refused before any download", async () => {
  publish();
  const result = await install({}, fakeUname("Linux", "riscv64"));
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("no binary for the CPU 'riscv64'");
  expect(requested).toEqual([]);
});

test("an unset HOME is refused before any download", async () => {
  publish();
  const result = await install({ HOME: undefined });
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("HOME is not set");
  expect(requested).toEqual([]);
});

test("a directory where desk would go is refused, not installed into", async () => {
  publish();
  mkdirSync(installed(), { recursive: true });
  const result = await install();
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("is a directory");
  expect(existsSync(join(installed(), ".desk.installing"))).toBe(false);
});
