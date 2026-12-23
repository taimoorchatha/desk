// Issue #99: bubblewrap 0.3.0 has no --ro-bind-try, so every command failed.
// A fake bwrap that only answers --version stands in for each distro's.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { bwrapTooOld, bwrapTooOldAtStart, checkBwrapAtStart, MIN_BWRAP } from "../../src/sandbox/bwrap-version.ts";
import { threadTempDir } from "../../src/sandbox/index.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";

const bin = realpathSync(mkdtempSync(join(tmpdir(), "desk-bwrap-version-")));
// The sandbox's switch is read from here, never from the owner's data folder.
const deskHome = join(bin, "desk-home");
mkdirSync(deskHome);
const saved = { home: config.home, unsandboxed: config.unsandboxed };
Object.assign(config, { home: deskHome, unsandboxed: false });
afterAll(() => {
  checkBwrapAtStart(join(bin, "none"), false);
  Object.assign(config, saved);
  rmSync(bin, { recursive: true, force: true });
});

function fakeBwrap(name: string, script: string): string {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("bubblewrap older than the first with --ro-bind-try is too old, and the message says found, needed and how", () => {
  expect(MIN_BWRAP).toBe("0.3.1");
  const old = fakeBwrap("old", 'echo "bubblewrap 0.3.0"');
  const tooOld = bwrapTooOld(old);
  expect(tooOld?.detail).toBe(`the bubblewrap at ${old} is version 0.3.0, and desk needs 0.3.1 or newer to start commands in it`);
  expect(tooOld?.fix).toContain("install bubblewrap 0.3.1 or newer");
  expect(tooOld?.fix).toContain("/usr/local/bin");
  expect(bwrapTooOld(fakeBwrap("ancient", 'echo "bubblewrap 0.1.8"'))).toBeDefined();
});

test("0.3.1, 0.4 and later pass, compared as numbers", () => {
  for (const version of ["0.3.1", "0.4.0", "0.10.0", "1.0.0"]) {
    expect({ version, tooOld: bwrapTooOld(fakeBwrap(`v${version}`, `echo "bubblewrap ${version}"`)) }).toEqual({ version, tooOld: undefined });
  }
});

// The sandbox's own test command then shows what bwrap says.
test("a version that can't be read is not called too old", () => {
  expect(bwrapTooOld(fakeBwrap("silent", "exit 1"))).toBeUndefined();
  expect(bwrapTooOld(fakeBwrap("garbled", 'echo "bubblewrap"'))).toBeUndefined();
  expect(bwrapTooOld(join(bin, "missing"))).toBeUndefined();
});

test("the start-up check is kept for commands to read, and only when bwrap is the sandbox", () => {
  const old = fakeBwrap("start-old", 'echo "bubblewrap 0.3.0"');
  expect(checkBwrapAtStart(old, false)).toBeUndefined();
  expect(bwrapTooOldAtStart()).toBeUndefined();
  const found = checkBwrapAtStart(old, true);
  expect(found?.detail).toContain("version 0.3.0");
  expect(bwrapTooOldAtStart()).toBe(found);
});

// With the switch off, commands start without bwrap, as with DESK_UNSANDBOXED=1.
test("with the sandbox off in Settings, an old bwrap refuses nothing, and refuses again once it is back on", async () => {
  const old = fakeBwrap("switch-old", 'echo "bubblewrap 0.2.0"');
  const permissions = join(deskHome, "permissions.json");
  const workspace = join(bin, "ws");
  mkdirSync(workspace);
  const thread = `t-bwrap-switch-${process.pid}`;
  const run = () => runCommandTool.run(runCommandTool.parse({ command: "echo ran" }), { workspace, thread, signal: new AbortController().signal, seen: new Map() } as never);
  try {
    writeFileSync(permissions, JSON.stringify({ rules: [], sandbox: { on: false } }));
    // serve.ts prints "commands can't run" from this, so nothing is printed.
    expect(checkBwrapAtStart(old, true)).toBeUndefined();
    expect(bwrapTooOldAtStart()).toBeUndefined();
    expect((await run()).output).toContain("ran");

    writeFileSync(permissions, JSON.stringify({ rules: [], sandbox: { on: true } }));
    expect(bwrapTooOldAtStart()?.detail).toContain("version 0.2.0");
    expect((await run()).output).toStartWith("The sandbox can't start, so the command didn't run");
  } finally {
    rmSync(permissions, { force: true });
    rmSync(threadTempDir(thread), { recursive: true, force: true });
  }
});

// serve.ts can't be started with a fake bwrap (desk finds bwrap only in
// system folders), so this checks the start-up line reads the one check.
test("desk's start-up prints the too-old line", () => {
  const serve = readFileSync(join(import.meta.dir, "../../src/serve.ts"), "utf8");
  expect(serve).toContain("const bwrapTooOld = checkBwrapAtStart();");
  expect(serve).toContain("if (bwrapTooOld) console.warn(`desk: commands can't run: ${bwrapTooOld.detail}. To fix: ${bwrapTooOld.fix}`);");
});
