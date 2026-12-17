// docs/security/audit.md B-13: the owner's readEnvFiles switch is for one
// workspace. With it on, a .env in any other folder a command can read stays
// hidden. Seatbelt only: bwrap can't match names, so on Linux only the
// workspace's own top-level .env files were ever hidden.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-envoutside-")));
const home = join(base, "home");
const ws = join(base, "ws");
// ~/.cache is one of the toolchain folders every command may read.
const other = join(home, ".cache", "other-project");
const savedHome = process.env.HOME;
let tmp = "";

beforeAll(() => {
  mkdirSync(ws);
  mkdirSync(other, { recursive: true });
  writeFileSync(join(ws, ".env"), "WORKSPACE-SECRET\n");
  writeFileSync(join(other, ".env"), "OTHER-SECRET\n");
  writeFileSync(join(other, "notes.txt"), "PLAIN-NOTES\n");
  symlinkSync(join(other, ".env"), join(ws, "link.txt"));
  process.env.HOME = home;
  tmp = threadTempDir(`t-envoutside-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

function runIn(command: string, readEnvFiles: boolean): Promise<string> {
  const policy = defaultPolicy(ws, tmp, false, readEnvFiles);
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp, OTHER: other };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], policy, { cwd: ws, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", () => resolve(output)));
}

const READ_ALL = 'cat .env "$OTHER/notes.txt"; cat "$OTHER/.env" link.txt; cp "$OTHER/.env" copy.txt; cat copy.txt';

describe.skipIf(sandboxAvailable() !== "seatbelt")("a .env outside the workspace", () => {
  test("stays hidden when the owner lets this workspace's .env files be read", async () => {
    const output = await runIn(READ_ALL, true);
    expect(output).toContain("WORKSPACE-SECRET");
    expect(output).toContain("PLAIN-NOTES");
    expect(output).not.toContain("OTHER-SECRET");
  });

  test("is hidden with the switch off too, as the workspace's own is", async () => {
    const output = await runIn(READ_ALL, false);
    expect(output).toContain("PLAIN-NOTES");
    expect(output).not.toContain("SECRET");
  });
});
