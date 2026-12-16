// Rule 1 of docs/spec/m3.md: every process desk spawns for the model goes
// through src/sandbox/. This scans src/ for any other way to start a process.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const PATTERNS = [/\bspawn\(/, /Bun\.spawn/, /Bun\.spawnSync/, /Bun\.\$/, /child_process/, /\bexecSync?\(/, /\bexecFile\(/];
// dev.ts starts desk itself; the checkpoint runner has its own policy.
// Remote machines (cloud.md, Increment 2, approved by the owner): ssh.ts runs
// ssh and ssh-keygen with a fixed argv the model never writes.
const ALLOWED_FILES = ["src/dev.ts", "src/checkpoints/git.ts", "src/machines/ssh.ts"];
// `desk service` runs systemctl, loginctl and launchctl for the owner, never for the model.
const ALLOWED_FOLDERS = ["src/sandbox/", "src/service/"];

function spawnSites(): string[] {
  const files = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" });
  const sites: string[] = [];
  for (const file of files.filter((name) => /\.tsx?$/.test(name))) {
    const path = join("src", file);
    const lines = readFileSync(join(root, path), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (PATTERNS.some((pattern) => pattern.test(line))) sites.push(`${path}:${i + 1}: ${line.trim()}`);
    });
  }
  return sites;
}

function isAllowed(site: string): boolean {
  const path = site.split(":")[0]!;
  // The browser `open` for the setup link runs no model input.
  const isBrowserOpen = path === "src/serve.ts" && site.includes('Bun.spawn(["open", setupUrl])');
  // `desk remote open` opens the box's sign-in link the same way, with `open` or
  // `xdg-open`. The whole line must be that call, so no second spawn rides on it.
  const code = site.slice(site.indexOf(": ") + 2);
  const isRemoteOpen = path === "src/cli/remote.ts" && code === "Bun.spawn([opener, signInUrl]);";
  // doctor runs ps on desk's own pid to read its starting environment; a
  // sandboxed ps can't, because Seatbelt refuses to exec a setuid program.
  const isDoctorPs = path === "src/cli/doctor.ts" && site.includes('import { execFileSync } from "node:child_process"');
  const isInAllowedFolder = ALLOWED_FOLDERS.some((folder) => path.startsWith(folder));
  return isInAllowedFolder || ALLOWED_FILES.includes(path) || isBrowserOpen || isRemoteOpen || isDoctorPs;
}

test("only src/sandbox/ spawns processes for the model", () => {
  const sites = spawnSites();
  expect(sites.some((site) => site.startsWith("src/sandbox/index.ts"))).toBe(true);
  expect(sites.filter((site) => !isAllowed(site))).toEqual([]);
});

test("the remote machines increment may spawn only from its own files, and open one link", () => {
  expect(isAllowed("src/service/systemd.ts:5: Bun.spawnSync(argv)")).toBe(true);
  expect(isAllowed("src/machines/ssh.ts:5: Bun.spawn(argv)")).toBe(true);
  expect(isAllowed("src/machines/known-hosts.ts:5: Bun.spawn(argv)")).toBe(false);
  expect(isAllowed("src/cli/remote.ts:9: Bun.spawn([opener, signInUrl]);")).toBe(true);
  expect(isAllowed('src/cli/remote.ts:9: Bun.spawn(["sh", "-c", line]);')).toBe(false);
  expect(isAllowed('src/cli/remote.ts:9: Bun.spawn([opener, signInUrl]); Bun.spawn(["sh", "-c", line]);')).toBe(false);
  expect(isAllowed("src/cli/remote.ts:9: if (x) Bun.spawn([opener, signInUrl]);")).toBe(false);
  const remoteOpens = spawnSites().filter((site) => site.startsWith("src/cli/remote.ts"));
  expect(remoteOpens.length).toBeLessThanOrEqual(1);
});
