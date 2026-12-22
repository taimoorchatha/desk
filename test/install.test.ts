// Runs install.sh against a local stand-in for GitHub's release downloads,
// with a throwaway HOME, so nothing touches the real ~/.local/bin. The
// binary it installs is a stand-in that only records how it was run, so no
// real service is installed and no browser opens.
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
    // A desk serving, as its guard answers a request with no session.
    if (path === "/api/status") return new Response("Unauthorized", { status: 401 });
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

// A stand-in desk: it records each command line and the DESK_HOME it got, and
// `service status` prints $HOME/service-status, which a test may write.
function fakeDesk(target: string, serviceExit = 0): string {
  const status = `if [ "$2" = status ]; then cat "$HOME/service-status" 2>/dev/null; fi\n`;
  return `#!/bin/sh\necho "$*|\${DESK_HOME-}" >> "$HOME/desk-calls"\n${status}if [ "$1" = service ]; then exit ${serviceExit}; fi\necho desk for ${target}\n`;
}

// As `desk service status --json` prints it.
function reportService(installed: boolean) {
  writeFileSync(join(home, "service-status"), JSON.stringify({ installed, running: installed, port: installed ? 4242 : null, linger: null, version: "9.9.9" }));
}

// A release with a different fake binary per target and a matching SHASUMS256.txt.
function publish(opts: { wrongHashFor?: string; serviceExit?: number } = {}) {
  files = new Map();
  const lines: string[] = [];
  for (const target of targets) {
    const name = `desk-9.9.9-${target}`;
    const body = fakeDesk(target, opts.serviceExit);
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

// DESK_PORT points the wait for desk at the stand-in server, never at port 4141.
async function install(env: Record<string, string | undefined> = {}, pathPrefix = "", args: string[] = [], file = script) {
  const proc = Bun.spawn(["sh", file, ...args], {
    env: { HOME: home, PATH: pathPrefix + "/usr/bin:/bin:/usr/sbin:/sbin", DESK_DOWNLOAD_BASE: server.url.href.replace(/\/$/, ""), DESK_PORT: String(server.port), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

const installed = () => join(home, ".local/bin/desk");
const calls = () => (existsSync(join(home, "desk-calls")) ? readFileSync(join(home, "desk-calls"), "utf8").trim().split("\n") : []);

test("installs the binary for this platform from the latest release, starts its service and opens it", async () => {
  publish();
  reportService(false);
  const result = await install({ DESK_HOME: "/elsewhere" });
  expect(result.code).toBe(0);
  expect(readFileSync(installed(), "utf8")).toBe(fakeDesk(hostTarget));
  expect(statSync(installed()).mode & 0o777).toBe(0o755);
  expect(requested).toEqual(["/latest/download/SHASUMS256.txt", `/latest/download/desk-9.9.9-${hostTarget}`, "/api/status"]);
  expect(result.out).toContain("export PATH=");
  // The service runs on the shell's DESK_HOME, so `desk open` asks the desk there.
  expect(calls()).toEqual(["service status --json|/elsewhere", "service install|/elsewhere", "open|/elsewhere"]);
});

// Installing again is how desk is upgraded, or pinned with DESK_VERSION.
test("installing again keeps a service installed before, with its own port and workspace", async () => {
  publish();
  reportService(true);
  const result = await install();
  expect(result.code).toBe(0);
  expect(readFileSync(installed(), "utf8")).toBe(fakeDesk(hostTarget));
  expect(calls()).toEqual(["service status --json|"]);
  expect(result.out).toContain("desk install: kept the desk service you installed before, with its port, workspace and data folder.");
  // Without the DESK_HOME it was pinned to, installing again would move the service onto ~/.desk.
  expect(result.out).toContain("run 'desk service install' again with the --port, --workspace and DESK_HOME you gave it.");
  expect(requested).not.toContain("/api/status");
});

test("--no-service installs the binary only, and starts nothing", async () => {
  publish();
  const result = await install({}, "", ["--no-service"]);
  expect(result.code).toBe(0);
  expect(existsSync(installed())).toBe(true);
  expect(result.out).toContain("desk install: run 'desk' to start it");
  expect(calls()).toEqual([]);
  expect(requested).not.toContain("/api/status");
});

// 4: linger is off on Linux. 6: the data folder holds files desk didn't make (issue #97).
for (const serviceExit of [4, 6]) {
  test(`a service that can't start (exit ${serviceExit}) leaves desk installed, opens nothing, and says how to go on`, async () => {
    publish({ serviceExit });
    const result = await install();
    expect(result.code).toBe(0);
    expect(result.err).toContain("desk is installed, but its service isn't running");
    expect(calls()).toEqual(["service status --json|", "service install|"]);
    expect(requested).not.toContain("/api/status");
  });
}

// A desk run by hand has no folder check, so it would open the folder the service refused.
test("a refused data folder (exit 6) points to another folder, never to running desk by hand", async () => {
  publish({ serviceExit: 6 });
  const result = await install();
  expect(result.err).toBe("desk install: desk is installed, but its service isn't running: it won't use that data folder (see above). Pick another folder with 'DESK_HOME=/path/to/folder desk service install', and don't run 'desk' on that folder by hand.\n");
  publish({ serviceExit: 4 });
  const other = await install();
  expect(other.err).toContain("or run 'desk' to start it by hand");
});

test("over SSH no second link ends the one the service printed for the laptop", async () => {
  publish();
  const result = await install({ SSH_CONNECTION: "10.0.0.2 50000 10.0.0.1 22" });
  expect(result.code).toBe(0);
  expect(calls()).toEqual(["service status --json|", "service install|"]);
});

test("an unknown option is refused before any download", async () => {
  publish();
  const result = await install({}, "", ["--yes"]);
  expect([result.code, result.err]).toEqual([1, "desk install: unknown option '--yes' (the only one is --no-service)\n"]);
  expect(requested).toEqual([]);
});

// The script runs from one function called on its last line, so `curl | sh`
// on a download that stopped part-way runs none of it.
test("a download cut short runs nothing", async () => {
  publish();
  const text = readFileSync(script, "utf8");
  const cut = join(home, "cut.sh");
  writeFileSync(cut, text.slice(0, text.indexOf('curl -fsSL "$url/$name"')));
  expect((await install({}, "", [], cut)).code).not.toBe(0);
  expect(requested).toEqual([]);
  expect(existsSync(installed())).toBe(false);
});

test("DESK_VERSION picks that release", async () => {
  publish();
  const result = await install({ DESK_VERSION: "9.9.9" }, "", ["--no-service"]);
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
