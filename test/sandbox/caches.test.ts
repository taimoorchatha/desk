// docs/security/audit.md B-14: ~/Library/Caches holds browsers' caches of the
// pages the owner visited, so commands may read only the toolchain caches in
// it. macOS only: the folder doesn't exist elsewhere.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPolicy, readablePaths, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { seatbeltArgs } from "../../src/sandbox/seatbelt.ts";

const TOOL_CACHES = ["Homebrew", "pip", "go-build", "pnpm", "Yarn", "node-gyp", "ms-playwright", "typescript", "deno", "org.swift.swiftpm", "com.apple.python/Applications", "com.apple.python/Library"];
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-caches-")));
const home = join(base, "home");
const ws = join(base, "ws");
const caches = join(home, "Library", "Caches");
const browser = join(caches, "Google", "Chrome", "Default", "Cache");
const savedHome = process.env.HOME;
let tmp = "";

beforeAll(() => {
  mkdirSync(ws);
  mkdirSync(browser, { recursive: true });
  writeFileSync(join(browser, "data_0"), "VISITED-PAGE\n");
  // Bun's and python3's caches hold compiled copies of source files from any
  // folder they ran, hidden ones included. python3 mirrors the source's path.
  mkdirSync(join(caches, "bun", "@t@"), { recursive: true });
  writeFileSync(join(caches, "bun", "@t@", "a.pile"), "TS-SECRET\n");
  mkdirSync(join(caches, "com.apple.python", home, ".desk-vault"), { recursive: true });
  writeFileSync(join(caches, "com.apple.python", home, ".desk-vault", "vault.cpython-39.pyc"), "PY-SECRET\n");
  // Names one of the allowed ones would match as a prefix, or nested deeper.
  for (const lookalike of ["pipx", "bun.old", "comXapple.python", "Google/x/Library/Caches/pip"]) {
    mkdirSync(join(caches, lookalike), { recursive: true });
    writeFileSync(join(caches, lookalike, "entry"), "LOOKALIKE\n");
  }
  for (const name of TOOL_CACHES) {
    mkdirSync(join(caches, name), { recursive: true });
    writeFileSync(join(caches, name, "entry"), `CACHED ${name}\n`);
  }
  process.env.HOME = home;
  tmp = threadTempDir(`t-caches-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

function runIn(command: string): Promise<string> {
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], defaultPolicy(ws, tmp, false), { cwd: ws, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", () => resolve(output)));
}

describe.skipIf(process.platform !== "darwin")("~/Library/Caches", () => {
  test("the readable list names the toolchain caches, never the whole folder", () => {
    const readable = readablePaths();
    for (const name of TOOL_CACHES) expect(readable).toContain(join(caches, name));
    expect(readable).not.toContain(caches);
  });

  test.skipIf(sandboxAvailable() !== "seatbelt")("a command reads each toolchain cache", async () => {
    const output = await runIn(TOOL_CACHES.map((name) => `cat ~/Library/Caches/${name}/entry`).join("; "));
    expect(output).toBe(TOOL_CACHES.map((name) => `CACHED ${name}\n`).join(""));
  });

  test.skipIf(sandboxAvailable() !== "seatbelt")("a command can't read a browser's cache, or list what else is there", async () => {
    const output = await runIn("cat ~/Library/Caches/Google/Chrome/Default/Cache/data_0; ls ~/Library/Caches; ls ~/Library/Caches/Google");
    expect(output).toBe("");
  });

  test.skipIf(sandboxAvailable() !== "seatbelt")("a folder that only looks like a toolchain cache stays unreadable", async () => {
    const lookalikes = ["pipx", "bun.old", "comXapple.python", "Google/x/Library/Caches/pip"];
    const output = await runIn(lookalikes.map((name) => `cat ~/Library/Caches/${name}/entry`).join("; "));
    expect(output).toBe("");
  });

  test.skipIf(sandboxAvailable() !== "seatbelt")("compiled copies of the owner's files stay unreadable, even from hidden folders", async () => {
    const pyc = join("~/Library/Caches/com.apple.python", home, ".desk-vault/vault.cpython-39.pyc");
    const output = await runIn(`cat ~/Library/Caches/bun/@t@/a.pile; cat ${pyc}; ls ~/Library/Caches/com.apple.python`);
    expect(output).toBe("");
  });

  // sandbox-exec's start-up grows with each path parameter (about 0.7 ms each).
  test("all the toolchain caches cost the profile what one does", () => {
    const policy = defaultPolicy(ws, tmp, false);
    // python3's entry has a folder above it to stat, so it is the one to match.
    const onlyPython = policy.readable.filter((path) => !path.startsWith(caches) || path === join(caches, "com.apple.python", "Library"));
    const params = (readable: string[]) => seatbeltArgs(["/usr/bin/true"], { ...policy, readable }, [home]).filter((arg) => arg === "-D").length;
    expect(params(policy.readable)).toBe(params(onlyPython));
  });

  // seatbelt.ts imports tools/paths.ts, which imports index.ts, which imports
  // seatbelt.ts; index.ts must not read seatbelt.ts's list while it loads.
  test("seatbelt.ts loads when it is the first sandbox file imported", () => {
    const seatbelt = join(import.meta.dir, "../../src/sandbox/seatbelt.ts");
    const run = Bun.spawnSync(["bun", "--no-env-file", "-e", `await import(${JSON.stringify(seatbelt)})`], { stderr: "pipe" });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
  });

  test("a policy that leaves the caches out grants none of them", () => {
    const policy = { ...defaultPolicy(ws, tmp, false), readable: [] };
    const profile = seatbeltArgs(["/usr/bin/true"], policy, [home])[2]!;
    // The only anchored regexes left are the terminals' tty deny (audit.md
    // T-9) and the one that picks the workspace's own entries by depth.
    expect(profile).not.toMatch(/regex #"\^(?!\/dev\/|(?:\/\[\^\/\]\+)+\$")/);
  });
});
