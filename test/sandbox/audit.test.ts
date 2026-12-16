// Rule 1 of docs/spec/m3.md: every process desk spawns for the model goes
// through src/sandbox/. This scans src/ for any other way to start a process.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const PATTERNS = [/\bspawn\(/, /Bun\.spawn/, /Bun\.spawnSync/, /Bun\.\$/, /child_process/, /\bexecSync?\(/, /\bexecFile\(/];
// dev.ts starts desk itself; the checkpoint runner has its own policy.
const ALLOWED_FILES = ["src/dev.ts", "src/checkpoints/git.ts"];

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
  // doctor runs ps on desk's own pid to read its starting environment; a
  // sandboxed ps can't, because Seatbelt refuses to exec a setuid program.
  const isDoctorPs = path === "src/cli/doctor.ts" && site.includes('import { execFileSync } from "node:child_process"');
  return path.startsWith("src/sandbox/") || ALLOWED_FILES.includes(path) || isBrowserOpen || isDoctorPs;
}

test("only src/sandbox/ spawns processes for the model", () => {
  const sites = spawnSites();
  expect(sites.some((site) => site.startsWith("src/sandbox/index.ts"))).toBe(true);
  expect(sites.filter((site) => !isAllowed(site))).toEqual([]);
});
