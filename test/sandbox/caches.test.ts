// docs/security/audit.md B-14: ~/Library/Caches holds browsers' caches of the
// pages the owner visited, so commands may read only the toolchain caches in
// it. macOS only: the folder doesn't exist elsewhere.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPolicy, readablePaths, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";

const TOOL_CACHES = ["Homebrew", "pip", "go-build", "pnpm", "Yarn", "node-gyp", "ms-playwright", "typescript", "deno", "org.swift.swiftpm"];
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
  for (const name of TOOL_CACHES) {
    mkdirSync(join(caches, name));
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
});
