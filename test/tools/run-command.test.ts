import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import type { ToolCtx } from "../../src/types.ts";
import { runTool } from "../../src/tools/registry.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";
import { checkBwrapAtStart } from "../../src/sandbox/bwrap-version.ts";
import { isRunning } from "../sandbox/required.ts";

const ws = realpathSync(mkdtempSync(join(tmpdir(), "desk-run-")));
const thread = `t-${process.pid}`;
afterAll(() => {
  rmSync(ws, { recursive: true, force: true });
  rmSync(join(tmpdir(), `desk-${thread}`), { recursive: true, force: true });
});

function ctx(signal = new AbortController().signal): ToolCtx {
  return { workspace: ws, thread, signal, seen: new Map() };
}

function run(input: Record<string, unknown>, c = ctx()) {
  return runCommandTool.run(runCommandTool.parse(input), c);
}

async function waitFor(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await Bun.sleep(20);
}

test("a nonzero exit code is shown, not an error", async () => {
  const result = await run({ command: "echo hi; echo oops >&2; exit 3" });
  expect(result.isError).toBe(false);
  expect(result.output).toBe("Exit code 3.\n\nstdout:\nhi\n\n\nstderr:\noops\n");
  // The output holds stdout and stderr, so the display doesn't repeat them.
  expect(result.display).toEqual({ type: "command", command: "echo hi; echo oops >&2; exit 3", exitCode: 3, sandboxed: true, network: false });
});

// On a distro with bubblewrap 0.3.0, every command failed with bwrap's own
// "Unknown option --ro-bind-try", which the model read as "command not found".
test("a command names the sandbox when the bubblewrap found at start is too old (#99)", async () => {
  const bin = mkdtempSync(join(tmpdir(), "desk-fake-bwrap-"));
  const fake = join(bin, "bwrap");
  writeFileSync(fake, '#!/bin/sh\necho "bubblewrap 0.3.0"\n');
  chmodSync(fake, 0o755);
  try {
    expect(checkBwrapAtStart(fake, true)?.detail).toContain("version 0.3.0");
    const result = await run({ command: "echo hi" });
    expect(result.isError).toBe(true);
    expect(result.output).toStartWith(`The sandbox can't start, so the command didn't run: the bubblewrap at ${fake} is version 0.3.0, and desk needs 0.3.1 or newer`);
    expect(result.output).toContain("The owner can fix it: install bubblewrap 0.3.1 or newer");
    writeFileSync(fake, '#!/bin/sh\necho "bubblewrap 0.4.0"\n');
    expect(checkBwrapAtStart(fake, true)).toBeUndefined();
    expect((await run({ command: "echo hi" })).output).toBe("Exit code 0.\n\nstdout:\nhi\n");
  } finally {
    checkBwrapAtStart(fake, false);
    rmSync(bin, { recursive: true, force: true });
  }
});

// Unsandboxed, nothing cuts the network, so the badge must not say it is off.
test("an unsandboxed command is recorded as having network", async () => {
  const saved = config.unsandboxed;
  config.unsandboxed = true;
  try {
    const result = await run({ command: "echo hi" });
    expect(result.display).toMatchObject({ sandboxed: false, network: true });
  } finally {
    config.unsandboxed = saved;
  }
});

test("runs in the workspace folder", async () => {
  const result = await run({ command: "pwd" });
  expect(result.output).toBe(`Exit code 0.\n\nstdout:\n${ws}\n`);
});

test("ANTHROPIC_API_KEY is not in the command's environment", async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-must-not-leak";
  try {
    const result = await run({ command: "env" });
    expect(result.output).not.toContain("ANTHROPIC_API_KEY");
    expect(result.output).not.toContain("sk-must-not-leak");
    expect(result.output).toContain("PATH=");
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  }
});

test("the timeout kills sleep 30", async () => {
  const started = Date.now();
  const result = await run({ command: "sleep 30", timeout_s: 0.3 });
  expect(Date.now() - started).toBeLessThan(3000);
  expect(result.isError).toBe(true);
  expect(result.output).toBe("Timed out after 0.3 s and was killed.");
});

test("an abort kills a child in the group", async () => {
  const sleeper = `sleep 30.${process.pid}`;
  const controller = new AbortController();
  const running = run({ command: `${sleeper} & wait` }, ctx(controller.signal));
  await waitFor(() => isRunning(sleeper));
  expect(isRunning(sleeper)).toBe(true);

  controller.abort();
  const result = await running;
  expect(result.isError).toBe(true);
  expect(result.output).toBe("Stopped by the user and killed.");
  await waitFor(() => !isRunning(sleeper));
  expect(isRunning(sleeper)).toBe(false);
});

test("head -c 50000000 /dev/zero stays within the memory cap", async () => {
  const result = await run({ command: "head -c 50000000 /dev/zero" });
  const kept = 2 * 32 * 1024;
  expect(result.output).toContain(`[... ${50_000_000 - kept} bytes cut ...]`);
  expect(result.output.length).toBeLessThan(kept + 200);
});

test("a background process holding the pipes doesn't block the result", async () => {
  const started = Date.now();
  const result = await run({ command: "sleep 3 & echo started" });
  expect(Date.now() - started).toBeLessThan(2500);
  expect(result.output).toContain("started");
});

test("parse refuses an empty command and a bad timeout", () => {
  expect(() => runCommandTool.parse({ command: "" })).toThrow(/command/);
  expect(() => runCommandTool.parse({ command: "ls", timeout_s: -1 })).toThrow(/timeout_s/);
  expect(runCommandTool.title({ command: "npm test\necho done" })).toBe("run npm test");
});

test("commands run sandboxed, with the thread's own TMPDIR", async () => {
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-run-home-")));
  writeFileSync(join(fakeHome, "secret"), "HOME-SECRET");
  const savedHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const result = await run({ command: 'cat ~/secret; echo "tmp=$TMPDIR"' });
    expect(result.output).not.toContain("HOME-SECRET");
    expect(result.output).toContain(`tmp=${realpathSync(join(tmpdir(), `desk-${thread}`))}\n`);
  } finally {
    process.env.HOME = savedHome;
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("a workspace that is the home folder is refused before anything runs", async () => {
  const result = await runTool([runCommandTool], { name: "run_command", input: { command: "true" } }, { ...ctx(), workspace: homedir() });
  expect(result).toEqual({ status: "error", output: `${homedir()} can't be a workspace: it is / or your home folder` });
});

test("network is an optional boolean", () => {
  expect(runCommandTool.parse({ command: "curl x", network: true })).toEqual({ command: "curl x", network: true });
  expect(() => runCommandTool.parse({ command: "ls", network: "yes" })).toThrow(/network/);
});
